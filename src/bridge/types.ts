export interface BridgeContextResult {
  hasOpenProject: boolean;
  time?: {
    timeInBars: number;
    timeInSecs: number;
    playbackSpeed: number;
    isPlaying: boolean;
    bpm: number;
  };
  compositionSymbolId?: string;
  compositionName?: string;
  compositionPath?: string[];
  selectedChildren?: Array<{ childId: string; name: string }>;
  outputView?: {
    isPinned: boolean;
    childId?: string;
    symbolName?: string;
    path?: string[];
  };
}

export interface BridgeGraphInput {
  id: string;
  name: string;
  isDefault: boolean;
  value: unknown;
}

export interface BridgeCodeInputStatus {
  input: string;
  line: number;
  message: string;
}

export interface BridgeGraphChild {
  childId: string;
  symbolId: string;
  symbolName: string;
  name?: string;
  smartTitle?: string;
  isBypassed?: boolean;
  isDisabled?: boolean;
  status?: string;
  statusMessage?: string;
  statusInside?: string;
  codeInputStatus?: BridgeCodeInputStatus[];
  posX?: number;
  posY?: number;
  inputs: BridgeGraphInput[];
}

export interface BridgeGraphConnection {
  sourceParentOrChildId: string;
  sourceSlotId: string;
  targetParentOrChildId: string;
  targetSlotId: string;
}

export interface BridgeGraphStateResult {
  symbolId: string;
  symbolName: string;
  children: BridgeGraphChild[];
  connections: BridgeGraphConnection[];
  missingChildren?: Array<{
    childId: string;
    symbolId: string;
    displayName: string;
    posX?: number;
    posY?: number;
  }>;
  missingConnections?: Array<BridgeGraphConnection & { multiInputIndex: number }>;
}

export interface BridgeLogEntry {
  seq: number;
  time: string;
  level: string;
  message: string;
  sourceId?: string | null;
}

export interface BridgeLogTailResult {
  entries: BridgeLogEntry[];
  latestSeq: number;
  oldestAvailableSeq: number;
}

export interface BridgeShaderFailure {
  time: string;
  name: string;
  entryPoint?: string;
  reason?: string;
  ownerPath?: string;
  ownerId?: string;
  sourcePath?: string;
  sourceLineCount?: number;
  diagnostics: Array<{
    isError: boolean;
    file?: string;
    line: number;
    column: number;
    text: string;
  }>;
}

export interface BridgeShaderErrorsResult {
  count: number;
  failures: BridgeShaderFailure[];
}

export interface ReplacedWireRecord {
  timestamp: string;
  compositionId: string;
  targetChildId: string;
  targetNodeName: string;
  targetInputId: string;
  targetInputName: string;
  replacedSourceChildId: string;
  replacedSourceNodeName: string;
  replacedSourceOutputId: string;
  replacedSourceOutputName: string;
  reason: "replace_flag" | "unknown_input_post_check";
}
