export type PreviewKind = "pdf" | "image" | "markdown" | "text" | "docx" | "xlsx";

export interface PreviewSession {
  ticket: string;
  kind: PreviewKind;
  mime: string;
  filename: string;
  size: number;
  expiresAt: string;
  textMaxBytes: number;
}
