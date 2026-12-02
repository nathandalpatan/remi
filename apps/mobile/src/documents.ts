import { packColumns, validateColumnLayout, type Batch, type ColumnItem, type ColumnLayout, type DuplicateDecision, type Receipt } from '@remi/core';
import { Directory, File, Paths } from 'expo-file-system';
import { openDatabaseAsync } from 'expo-sqlite';

export const HOME_CURRENCY = 'NZD';

export type ScanFilter = 'original' | 'colour' | 'bw';
export type SavedReceipt = Receipt & {
  originalFile: string;
  processedFile?: string;
  thumbnailFile?: string;
  thumbnailUri?: string;
  filter: ScanFilter;
  processingStatus: 'queued' | 'processing' | 'ready' | 'failed';
  ocrText: string;
};
export type SavedExport = { id: string; revision: number; file: string; createdAt: string };
export type SavedDocument = {
  batch: Batch;
  receipts: SavedReceipt[];
  exports: SavedExport[];
  revision: number;
  updatedAt: string;
  layout: ColumnLayout;
  duplicateDecisions?: DuplicateDecision[];
};

const receiptDir = new Directory(Paths.document, 'receipts');
const exportDir = new Directory(Paths.document, 'exports');
const db = openDatabaseAsync('remi.db').then(async (connection) => {
  await connection.execAsync('CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  receiptDir.create({ idempotent: true });
  exportDir.create({ idempotent: true });
  return connection;
});
type Connection = Awaited<typeof db>;
let writes: Promise<unknown> = Promise.resolve();

export function newId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function receiptFromPhoto(photo: { uri: string; width: number; height: number }, batchId: string): Receipt {
  return {
    id: newId(), batchId, image: { uri: photo.uri, widthPx: photo.width, heightPx: photo.height },
    merchant: null, date: null, category: null, amountCents: null, currency: null,
    gstCents: null, fx: null, notes: '', confirmed: false,
  };
}

function layoutItems(receipts: SavedReceipt[]): ColumnItem[] {
  return receipts.map((receipt) => ({ id: receipt.id, widthPx: receipt.image.widthPx,
    heightPx: receipt.image.heightPx, lines: receipt.ocrLines, breaks: receipt.breakFractions }));
}

/** Fills the defaults every stored receipt relies on. */
function normalizeReceipt(receipt: SavedReceipt): SavedReceipt {
  const imageRevision = receipt.imageRevision ?? 0;
  const amountMinorUnits = receipt.amountMinorUnits ?? null;
  return {
    ...receipt,
    imageRevision,
    jobRevision: receipt.jobRevision ?? 0,
    amountMinorUnits,
    claimIncluded: receipt.claimIncluded ?? true,
    originalPhotoAvailable: receipt.originalPhotoAvailable ?? false,
    processingStatus: receipt.processingStatus ?? (receipt.processedFile ? 'ready' : 'queued'),
    financialVerification: receipt.financialVerification ?? {
      amount: { status: amountMinorUnits === null ? 'unverified' : 'provisional' },
      currency: { status: 'unverified' },
    },
    integrity: receipt.integrity ?? {
      state: 'needs_review', issues: ['not_assessed'], imageRevision, assessmentRevision: 0,
    },
  };
}

function normalizeDocument(doc: SavedDocument): SavedDocument {
  return { ...doc, receipts: doc.receipts.map(normalizeReceipt), duplicateDecisions: doc.duplicateDecisions ?? [] };
}

function hydrate(doc: SavedDocument): SavedDocument {
  const normalized = normalizeDocument(doc);
  return {
    ...normalized,
    receipts: normalized.receipts.map((receipt) => {
      const processed = receipt.processedFile ? new File(receiptDir, receipt.processedFile) : null;
      const source = new File(receiptDir, receipt.originalFile);
      const display = receipt.processingStatus === 'ready' && processed?.exists ? processed
        : source.exists ? source : processed ?? source;
      return {
        ...receipt,
        image: { ...receipt.image, uri: display.uri },
        thumbnailUri: receipt.thumbnailFile && new File(receiptDir, receipt.thumbnailFile).exists
          ? new File(receiptDir, receipt.thumbnailFile).uri : undefined,
      };
    }),
  };
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const result = writes.then(task);
  writes = result.catch(() => undefined);
  return result;
}

async function read(connection: Connection, id: string): Promise<SavedDocument | null> {
  const row = await connection.getFirstAsync<{ data: string }>('SELECT data FROM documents WHERE id = ?', id);
  return row ? hydrate(JSON.parse(row.data) as SavedDocument) : null;
}

/** Saves `doc` as the next revision; an export alone does not count as a document change. */
async function write(connection: Connection, doc: SavedDocument, newRevision = true): Promise<SavedDocument> {
  if (newRevision) doc.revision += 1;
  doc.updatedAt = new Date().toISOString();
  const result = await connection.runAsync('UPDATE documents SET data = ? WHERE id = ?', JSON.stringify(doc), doc.batch.id);
  if (result.changes !== 1) throw new Error('Document was not saved');
  return doc;
}

function repack(doc: SavedDocument): void {
  doc.layout = packColumns(layoutItems(doc.receipts), doc.layout.columnCount, doc.layout);
}

export async function listDocuments(): Promise<SavedDocument[]> {
  await writes;
  const rows = await (await db).getAllAsync<{ data: string }>('SELECT data FROM documents');
  return rows.map((row) => hydrate(JSON.parse(row.data) as SavedDocument)).sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
}

export async function getDocument(id: string): Promise<SavedDocument | null> {
  await writes;
  return read(await db, id);
}

export function createDocument(): Promise<SavedDocument> {
  return enqueue(async () => {
    const createdAt = new Date().toISOString();
    const batch: Batch = { id: newId(), name: `Expenses ${createdAt.slice(0, 10)}`, createdAt, homeCurrency: HOME_CURRENCY };
    const doc: SavedDocument = { batch, receipts: [], exports: [], revision: 0, updatedAt: createdAt, layout: packColumns([]), duplicateDecisions: [] };
    await (await db).runAsync('INSERT INTO documents (id, data) VALUES (?, ?)', batch.id, JSON.stringify(doc));
    return doc;
  });
}

export function updateDocument(id: string, change: (doc: SavedDocument) => SavedDocument): Promise<SavedDocument> {
  return enqueue(async () => {
    const connection = await db;
    const current = await read(connection, id);
    if (!current) throw new Error('Document no longer exists');
    const next = change(current);
    if (next.batch.id !== id) throw new Error('Document ID cannot change');
    if (next.layout === current.layout) repack(next);
    const receiptIds = new Set(next.receipts.map((receipt) => receipt.id));
    next.duplicateDecisions = (next.duplicateDecisions ?? []).filter((decision) =>
      receiptIds.has(decision.leftId) && receiptIds.has(decision.rightId));
    if (!next.layout.needsBreak.length) validateColumnLayout(next.layout, layoutItems(next.receipts));
    next.revision = current.revision;
    return write(connection, next);
  });
}

async function copyReceiptImage(uri: string, fileName: string): Promise<string> {
  await db;
  const target = new File(receiptDir, fileName);
  if (target.exists) {
    if (target.uri !== uri) throw new Error(`Receipt image filename already exists: ${fileName}`);
    return target.uri;
  }
  try { await new File(uri).copy(target); }
  catch (error) {
    if (target.exists) target.delete();
    throw error;
  }
  return target.uri;
}

/** Adds a reviewed receipt, or replaces `replaceId`'s image and fields with it as a new image revision. */
export function saveReceipt(id: string, receipt: SavedReceipt, originalUri: string, processedUri: string, replaceId?: string,
  expected?: { imageRevision: number; jobRevision: number }): Promise<SavedDocument> {
  return enqueue(async () => {
    const connection = await db;
    const doc = await read(connection, id);
    if (!doc) throw new Error('Document no longer exists');
    if (replaceId) {
      const existing = doc.receipts.find((item) => item.id === replaceId);
      if (!existing) throw new Error('Receipt no longer exists');
      if (receipt.processedFile && existing.processedFile === receipt.processedFile) return doc;
      if (expected && ((existing.imageRevision ?? 0) !== expected.imageRevision ||
        (existing.jobRevision ?? 0) !== expected.jobRevision)) throw new Error('Receipt changed; reopen it before replacing');
    } else if (doc.receipts.some((item) => item.id === receipt.id)) return doc;
    const created: string[] = [];
    const copy = async (uri: string, fileName: string) => {
      const existed = new File(receiptDir, fileName).exists;
      const target = await copyReceiptImage(uri, fileName);
      if (!existed) created.push(fileName);
      return target;
    };
    try {
      await copy(originalUri, receipt.originalFile);
      if (!receipt.processedFile) throw new Error('Processed image filename is required');
      receipt.image.uri = await copy(processedUri, receipt.processedFile);
      if (receipt.thumbnailFile && receipt.thumbnailUri) receipt.thumbnailUri = await copy(receipt.thumbnailUri, receipt.thumbnailFile);
      doc.receipts = replaceId ? doc.receipts.map((item) => {
        if (item.id !== replaceId) return item;
        const imageRevision = (item.imageRevision ?? 0) + 1;
        const integrity = receipt.integrity?.imageRevision === imageRevision
          ? { ...receipt.integrity, acknowledged: undefined }
          : { state: 'needs_review' as const, issues: ['image_changed'], imageRevision,
            assessmentRevision: (item.integrity?.assessmentRevision ?? 0) + 1 };
        return normalizeReceipt({ ...receipt, id: item.id, imageRevision, jobRevision: (item.jobRevision ?? 0) + 1,
          integrity });
      }) : [...doc.receipts, normalizeReceipt(receipt)];
      repack(doc);
      return await write(connection, doc);
    } catch (error) {
      for (const fileName of created) {
        const file = new File(receiptDir, fileName);
        if (file.exists) file.delete();
      }
      throw error;
    }
  });
}

/** Copies the earliest available source before the queued record becomes visible. */
export function queueReceipt(id: string, receipt: SavedReceipt, sourceUri: string): Promise<SavedDocument> {
  return enqueue(async () => {
    const connection = await db;
    const doc = await read(connection, id);
    if (!doc) throw new Error('Document no longer exists');
    if (doc.receipts.some((item) => item.id === receipt.id)) return doc;
    const sourceFile = new File(receiptDir, receipt.originalFile);
    const existed = sourceFile.exists;
    try {
      const source = await copyReceiptImage(sourceUri, receipt.originalFile);
      doc.receipts.push(normalizeReceipt({ ...receipt, image: { ...receipt.image, uri: source },
        processedFile: undefined, thumbnailFile: undefined, thumbnailUri: undefined,
        processingStatus: 'queued', imageRevision: receipt.imageRevision ?? 0,
        jobRevision: receipt.jobRevision ?? 0, confirmed: false }));
      repack(doc);
      return await write(connection, doc);
    } catch (error) {
      if (!existed && sourceFile.exists) sourceFile.delete();
      throw error;
    }
  });
}

export function claimNextReceipt(id: string, receiptId: string): Promise<SavedReceipt | null> {
  return enqueue(async () => {
    const connection = await db;
    const doc = await read(connection, id);
    const receipt = doc?.receipts.find((item) => item.id === receiptId);
    if (!doc || !receipt || receipt.processingStatus !== 'queued') return null;
    const next = { ...receipt, processingStatus: 'processing' as const, jobRevision: (receipt.jobRevision ?? 0) + 1 };
    doc.receipts = doc.receipts.map((item) => item.id === receiptId ? next : item);
    await write(connection, doc);
    return next;
  });
}

function activeJob(receipt: SavedReceipt | undefined, imageRevision: number, jobRevision: number): receipt is SavedReceipt {
  return !!receipt && receipt.processingStatus === 'processing' &&
    receipt.imageRevision === imageRevision && receipt.jobRevision === jobRevision;
}

export function completeReceiptProcessing(id: string, receiptId: string, imageRevision: number,
  jobRevision: number, processedUri: string, updates: Partial<SavedReceipt>): Promise<SavedDocument | null> {
  return enqueue(async () => {
    const connection = await db;
    const doc = await read(connection, id);
    const current = doc?.receipts.find((item) => item.id === receiptId);
    if (!doc || !activeJob(current, imageRevision, jobRevision)) return null;
    if (!updates.image || !(updates.image.widthPx > 0 && updates.image.heightPx > 0)) {
      throw new Error('Processed receipt dimensions are required');
    }
    const processedFile = `${receiptId}-r${imageRevision}-j${jobRevision}-processed.jpg`;
    const processedTarget = new File(receiptDir, processedFile);
    const existed = processedTarget.exists;
    const thumbnailFile = updates.thumbnailUri ? `${receiptId}-r${imageRevision}-j${jobRevision}-thumb.jpg` : undefined;
    const thumbnailTarget = thumbnailFile ? new File(receiptDir, thumbnailFile) : null;
    const thumbnailExisted = thumbnailTarget?.exists;
    try {
      const processed = await copyReceiptImage(processedUri, processedFile);
      const thumbnailUri = thumbnailFile && updates.thumbnailUri
        ? await copyReceiptImage(updates.thumbnailUri, thumbnailFile) : undefined;
      const next = normalizeReceipt({ ...current, ...updates,
        id: current.id, batchId: current.batchId, originalFile: current.originalFile,
        captureSource: current.captureSource, originalPhotoAvailable: current.originalPhotoAvailable,
        sourceSha256: updates.sourceSha256 ?? current.sourceSha256, claimIncluded: current.claimIncluded,
        imageRevision, jobRevision, processedFile, processingStatus: 'ready',
        image: { ...updates.image, uri: processed },
        thumbnailFile, thumbnailUri,
        financialVerification: updates.financialVerification ?? current.financialVerification,
        integrity: updates.integrity ?? { state: 'needs_review', issues: ['not_assessed'], imageRevision, assessmentRevision: 0 },
      });
      doc.receipts = doc.receipts.map((item) => item.id === receiptId ? next : item);
      repack(doc);
      return await write(connection, doc);
    } catch (error) {
      if (!existed && processedTarget.exists) processedTarget.delete();
      if (thumbnailTarget && !thumbnailExisted && thumbnailTarget.exists) thumbnailTarget.delete();
      throw error;
    }
  });
}

export function failReceiptProcessing(id: string, receiptId: string, imageRevision: number,
  jobRevision: number): Promise<SavedDocument | null> {
  return enqueue(async () => {
    const connection = await db;
    const doc = await read(connection, id);
    if (!doc || !activeJob(doc.receipts.find((item) => item.id === receiptId), imageRevision, jobRevision)) return null;
    doc.receipts = doc.receipts.map((item) => item.id === receiptId ? {
      ...item, processingStatus: 'failed' as const,
      integrity: { state: 'processing_failed' as const, issues: ['processing_failed'],
        imageRevision, assessmentRevision: (item.integrity?.assessmentRevision ?? 0) + 1 },
    } : item);
    return write(connection, doc);
  });
}

export function retryReceiptProcessing(id: string, receiptId: string): Promise<SavedDocument | null> {
  return enqueue(async () => {
    const connection = await db;
    const doc = await read(connection, id);
    const current = doc?.receipts.find((item) => item.id === receiptId);
    if (!doc || !current || current.processingStatus !== 'failed' || !new File(receiptDir, current.originalFile).exists) return null;
    doc.receipts = doc.receipts.map((item) => item.id === receiptId ? {
      ...item, processingStatus: 'queued' as const, jobRevision: (item.jobRevision ?? 0) + 1,
    } : item);
    return write(connection, doc);
  });
}

export function cancelQueuedReceipt(id: string, receiptId: string): Promise<SavedDocument | null> {
  return enqueue(async () => {
    const connection = await db;
    const doc = await read(connection, id);
    const current = doc?.receipts.find((item) => item.id === receiptId);
    if (!doc || !current || !['queued', 'processing'].includes(current.processingStatus)) return null;
    doc.receipts = doc.receipts.filter((item) => item.id !== receiptId);
    doc.duplicateDecisions = (doc.duplicateDecisions ?? []).filter((decision) =>
      decision.leftId !== receiptId && decision.rightId !== receiptId);
    repack(doc);
    await write(connection, doc);
    await cleanupFilesUnsafe();
    return doc;
  });
}

export async function saveExport(id: string, revision: number, pdf: Uint8Array): Promise<SavedExport> {
  return enqueue(async () => {
    const connection = await db;
    const doc = await read(connection, id);
    if (!doc) throw new Error('Document no longer exists');
    if (doc.revision !== revision) throw new Error('Document changed during export; please export again');
    const item: SavedExport = { id: newId(), revision, file: `${id}-${newId()}.pdf`, createdAt: new Date().toISOString() };
    const file = new File(exportDir, item.file);
    file.create();
    try {
      await file.write(pdf);
      doc.exports.push(item);
      await write(connection, doc, false);
      return item;
    } catch (error) {
      if (file.exists) file.delete();
      throw error;
    }
  });
}

export function exportUri(item: SavedExport): string {
  return new File(exportDir, item.file).uri;
}

export function originalUri(receipt: SavedReceipt): string {
  return new File(receiptDir, receipt.originalFile).uri;
}

export function deleteDocument(id: string): Promise<void> {
  return enqueue(async () => {
    await (await db).runAsync('DELETE FROM documents WHERE id = ?', id);
    await cleanupFilesUnsafe();
  });
}

export function cleanupFiles(): Promise<void> {
  return enqueue(cleanupFilesUnsafe);
}

async function cleanupFilesUnsafe(): Promise<void> {
  const rows = await (await db).getAllAsync<{ data: string }>('SELECT data FROM documents');
  const docs = rows.map((row) => JSON.parse(row.data) as SavedDocument);
  const images = new Set(docs.flatMap((doc) => doc.receipts.flatMap((receipt) => [receipt.originalFile, receipt.processedFile, receipt.thumbnailFile].filter((name): name is string => !!name))));
  const exports = new Set(docs.flatMap((doc) => doc.exports.map((item) => item.file)));
  for (const item of receiptDir.list()) if (item instanceof File && !images.has(item.name)) item.delete();
  for (const item of exportDir.list()) if (item instanceof File && !exports.has(item.name)) item.delete();
}

/** Resumes interrupted jobs and removes leftovers; runs once at startup, before any job or preview exists. */
export async function recoverDocuments(): Promise<void> {
  await enqueue(async () => {
    const connection = await db;
    for (const row of await connection.getAllAsync<{ data: string }>('SELECT data FROM documents')) {
      const stored = JSON.parse(row.data) as SavedDocument;
      const recovered = normalizeDocument(stored);
      recovered.receipts = recovered.receipts.map((receipt) => {
        const sourceExists = new File(receiptDir, receipt.originalFile).exists;
        const processedExists = !!receipt.processedFile && new File(receiptDir, receipt.processedFile).exists;
        const processingStatus = !sourceExists || receipt.processingStatus === 'ready' && !processedExists
          ? 'failed' : receipt.processingStatus === 'processing' ? 'queued' : receipt.processingStatus;
        return { ...receipt, processingStatus };
      });
      if (JSON.stringify(recovered) !== JSON.stringify(stored)) {
        const result = await connection.runAsync('UPDATE documents SET data = ? WHERE id = ?',
          JSON.stringify(recovered), recovered.batch.id);
        if (result.changes !== 1) throw new Error('Document recovery was not saved');
      }
    }
    await cleanupFilesUnsafe();
    // Scans, previews and CSVs in the cache are copies of receipt data; saved receipts live in receiptDir.
    // Best effort: a cache the OS is clearing must not stop documents from opening.
    try {
      for (const item of Paths.cache.list()) if (item instanceof File && item.name.startsWith('remi-')) item.delete();
    } catch { /* Retried on the next start. */ }
  });
}
