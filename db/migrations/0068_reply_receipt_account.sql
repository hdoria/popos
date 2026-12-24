-- The subscription each service call went through (docs/adr/0012), for Usage › Executions. Unset: a provider's key
-- answered, or the receipt is from before this. No reference: the receipt outlives its account, which then reads as
-- removed, and a write never waits for one being removed.
ALTER TABLE reply_receipts ADD COLUMN account text;
