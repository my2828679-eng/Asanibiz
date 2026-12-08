-- ============================================================================
-- AsaniBiz Cloudflare D1 Migration 0003: R2 Document Attachments & Duplicate Prevention
-- Preserves original documents in R2 and prevents duplicate invoices / stock entries.
-- ============================================================================

-- 33. Document Attachments (AI Munshi paperclip, receipt scanner, logos, product images)
CREATE TABLE IF NOT EXISTS document_attachments (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  r2_key TEXT NOT NULL UNIQUE,
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_size_bytes INTEGER NOT NULL CHECK(file_size_bytes >= 0),
  sha256_hash TEXT NOT NULL,
  source_channel TEXT NOT NULL CHECK(source_channel IN (
    'paperclip_gallery',
    'paperclip_camera',
    'paperclip_pdf',
    'paperclip_document',
    'receipt_scanner',
    'logo',
    'product_photo',
    'backup'
  )),
  document_type TEXT NOT NULL DEFAULT 'unknown' CHECK(document_type IN (
    'purchase_bill',
    'sale_receipt',
    'stock_list',
    'ledger_document',
    'expense_bill',
    'logo',
    'product_photo',
    'backup',
    'unknown'
  )),
  invoice_fingerprint TEXT,
  extracted_json TEXT,
  matched_entities_json TEXT,
  status TEXT NOT NULL DEFAULT 'uploaded' CHECK(status IN (
    'uploaded',
    'extracted',
    'duplicate_flagged',
    'approved',
    'rejected',
    'deleted'
  )),
  linked_entity_type TEXT,
  linked_entity_id TEXT,
  duplicate_of_id TEXT,
  created_by TEXT NOT NULL DEFAULT 'Owner',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_doc_att_biz_sha ON document_attachments(business_id, sha256_hash);
CREATE INDEX IF NOT EXISTS idx_doc_att_biz_fp ON document_attachments(business_id, invoice_fingerprint);
CREATE INDEX IF NOT EXISTS idx_doc_att_biz_status ON document_attachments(business_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_doc_att_biz_channel ON document_attachments(business_id, source_channel);
