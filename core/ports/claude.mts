import type { ClaudeParameters, ClaudeSnapshot, Diagnostic } from "../../contracts/manager.mjs";

export interface ClaudeRuntimeObservation {
  connection: ClaudeSnapshot["connection"];
  nativeAppearance?: "light" | "dark";
  renderer: ClaudeSnapshot["renderer"];
  diagnostics: Diagnostic[];
  revision: string | null;
}
export interface ClaudeMediaMetadata { mediaKind: "image" | "animatedImage" | "video"; mimeType: string }
export type ClaudeMediaInspector = (bytes: Uint8Array, extension: string) => Promise<ClaudeMediaMetadata>;
export type ClaudeMediaSource = { mediaBase64: string; mediaFilePath?: never } | { mediaFilePath: string; mediaBase64?: never };
export interface ClaudeStartupPayload { enabled: boolean; video: ({ mimeType: "video/mp4" } & ClaudeMediaSource) | null }
// The adapter owns only its target connection and renderer. Library
// selection, immutable media copies and operation receipts belong to core.
export interface ClaudeRuntimePort {
  // Adapters opt into file handoff; existing byte-based runtimes keep their
  // delivery policy without coupling the shared service to application names.
  readonly mediaDelivery?: "base64" | "file";
  inspect(): Promise<ClaudeRuntimeObservation>;
  // Returns true when this preparation launched or restarted the target.
  prepareApply?(): Promise<boolean>;
  apply(payload: { revision: string; mimeType: string; mediaKind: ClaudeMediaMetadata["mediaKind"]; parameters: ClaudeParameters } & ClaudeMediaSource, options?: { playStartup?: boolean }): Promise<ClaudeRuntimeObservation>;
  configureStartup(payload: ClaudeStartupPayload): Promise<void | { controllerMigrated?: boolean }>;
  remove(): Promise<ClaudeRuntimeObservation>;
  close(): Promise<void>;
}

export type AppearanceRuntimePort = ClaudeRuntimePort;
export type AppearanceRuntimeObservation = ClaudeRuntimeObservation;
export type AppearanceMediaInspector = ClaudeMediaInspector;
export type AppearanceMediaMetadata = ClaudeMediaMetadata;
export type AppearanceMediaSource = ClaudeMediaSource;
export type AppearanceStartupPayload = ClaudeStartupPayload;
