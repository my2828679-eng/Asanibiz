-- Preserve OCR text and track safe removal of scanned source images.
-- Existing rows remain valid; original R2 keys are retained as audit metadata.
ALTER TABLE document_attachments ADD COLUMN extracted_text TEXT;
ALTER TABLE document_attachments ADD COLUMN r2_deleted_at TEXT;
ALTER TABLE document_attachments ADD COLUMN extraction_completed_at TEXT;
CREATE INDEX IF NOT EXISTS idx_doc_att_biz_image_cleanup
  ON document_attachments(business_id, status, r2_deleted_at);
