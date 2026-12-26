// Why the voice service gets nothing (docs/adr/0019-voz-dos-agentes.md). A code
// of the contract between the two: nobody reads it on a screen.
export type VoiceRefusalCode =
  | "call.agent_not_in"
  | "call.ended"
  | "call.no_model"
  | "call.not_started"
  | "call.speaker";

export class VoiceRefusalError extends Error {
  override name = "VoiceRefusalError";
  readonly code: VoiceRefusalCode;

  constructor(code: VoiceRefusalCode) {
    super(code);
    this.code = code;
  }
}
