-- Pictures and PDFs a person chose to send to an agent with their message (src/shared/agent-files.ts,
-- src/core/postgres/agent-replies.ts). Only whether the reply sends them: the files themselves stay where they are,
-- in message_attachments of the calling message, and are read from there when the reply goes to the AI service.
-- Off for every reply written before.
ALTER TABLE agent_replies ADD COLUMN shares_files boolean NOT NULL DEFAULT false;
