-- Keep earlier tool operations and ledger records intact. Video charging uses
-- the parent parsing family plus an explicit activity for audit and receipts.
ALTER TABLE ds_tool_charge_events ADD COLUMN activity TEXT CHECK(
  activity IS NULL OR (activity='video_frames' AND operation='vision')
  OR (activity='video_asr' AND operation='parse')
);
