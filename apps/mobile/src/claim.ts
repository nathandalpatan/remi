import { renderReceiptPdf, toCsv, type Batch, type ColumnLayout, type DuplicateDecision, type ExportConfig, type Receipt } from '@remi/core';
import { File, Paths } from 'expo-file-system';
import * as ImageManipulator from 'expo-image-manipulator';
import * as Sharing from 'expo-sharing';
import { recognizeReceipt } from '../modules/remi-scan/src';

export async function renderPdf(batch: Batch, receipts: Receipt[], layout?: ColumnLayout,
  config?: ExportConfig, duplicateDecisions?: DuplicateDecision[]): Promise<Uint8Array> {
  const originalIds = new Set(config?.mode === 'image_only'
    ? (config.originalIds ?? []).filter((id) => config.receiptIds.includes(id)) : []);
  const originalBreaks = config?.mode === 'image_only' ? config.originalBreaks : undefined;
  const prepared: Receipt[] = [];
  for (const receipt of receipts) {
    if (!originalIds.has(receipt.id)) { prepared.push(receipt); continue; }
    const normalized = await ImageManipulator.manipulateAsync(receipt.image.uri, [], {
      compress: 1,
      format: /\.png(?:\?|$)/i.test(receipt.image.uri)
        ? ImageManipulator.SaveFormat.PNG : ImageManipulator.SaveFormat.JPEG,
    });
    const image = { uri: normalized.uri, widthPx: normalized.width, heightPx: normalized.height };
    // Without OCR boxes only a manual break can split a long original.
    const ocrLines = await recognizeReceipt(image.uri)
      .then((recognition) => recognition.lines.map(({ top, bottom }) => ({ top, bottom })), () => undefined);
    const breaks = originalBreaks?.[receipt.id];
    prepared.push({ ...receipt, image, ocrLines,
      breakFractions: breaks?.imageRevision === (receipt.imageRevision ?? 0) ? breaks.fractions : undefined });
  }
  return renderReceiptPdf({ batch, receipts: prepared, config, duplicateDecisions,
    loadImage: (uri) => new File(uri).bytes(), ...(layout && !originalIds.size ? { layout } : {}) });
}

export async function sharePdf(uri: string): Promise<void> {
  await Sharing.shareAsync(uri, { mimeType: 'application/pdf', UTI: 'com.adobe.pdf' });
}

export async function shareCsv(batch: Batch, receipts: Receipt[], duplicateDecisions?: DuplicateDecision[]): Promise<void> {
  const file = new File(Paths.cache, `remi-${batch.id}.csv`);
  await file.write(toCsv(receipts, batch.homeCurrency, duplicateDecisions));
  await Sharing.shareAsync(file.uri, { mimeType: 'text/csv', UTI: 'public.comma-separated-values-text' });
}

export async function previewPdf(batch: Batch, receipts: Receipt[], layout: ColumnLayout | undefined, revision: number,
  config?: ExportConfig, duplicateDecisions?: DuplicateDecision[]): Promise<void> {
  const file = new File(Paths.cache, `remi-preview-${batch.id}-${revision}.pdf`);
  await file.write(await renderPdf(batch, receipts, layout, config, duplicateDecisions));
  if (await file.canPreview({ mimeType: 'application/pdf' })) await file.preview({ title: batch.name, mimeType: 'application/pdf' });
  else await sharePdf(file.uri);
}
