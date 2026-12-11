export type EnumKind = "mapped-int" | "native-name";

export interface EnumDefinition {
  name: string;
  kind: EnumKind;
  isFlags: boolean;
  /** Option name -> numeric integer value */
  values: Record<string, number>;
  unresolved?: boolean;
  sourceFile?: string;
}

export interface TypeRegistrationEntry {
  typeName: string;
  /** true = 5-arg RegisterType (JSON converter exists); false = 3-arg RegisterType (connection-only) */
  hasJsonConverter: boolean;
  /** true = registered with JsonToEnumValue<T> */
  isNativeEnum: boolean;
  sourceFile?: string;
}

export interface CatalogInputSlot {
  /** Normalized lowercase GUID without braces */
  id: string;
  name: string;
  /** Exact C# type argument T from InputSlot<T> / MultiInputSlot<T> */
  type: string;
  isMultiInput: boolean;
  /** true = editable value, false = connection-only (no JSON converter), null = unknown type */
  hasJsonConverter: boolean | null;
  isConnectionOnly: boolean;
  /** Exact DefaultValue JSON from .t3 */
  defaultValue?: unknown;
  relevancy?: string;
  description?: string;
  enumKind?: EnumKind;
  enumType?: string;
  enumIsFlags?: boolean;
  /** Option name -> integer value */
  enumValues?: Record<string, number>;
  enumUnresolved?: boolean;
  /** Non-fatal anomaly note (e.g. MappedType on a float input) */
  anomaly?: string;
}

export interface CatalogOutputSlot {
  /** Normalized lowercase GUID without braces */
  id: string;
  name: string;
  type: string;
  slotKind?: string;
}

export interface CatalogOperator {
  /** Normalized lowercase GUID without braces */
  symbolId: string;
  fullName: string;
  shortName: string;
  namespace: string;
  packageName: string;
  summary?: string;
  helpText?: string;
  url?: string;
  aliases: string[];
  inputs: CatalogInputSlot[];
  outputs: CatalogOutputSlot[];
  sourceT3Path?: string;
  sourceCsPath?: string;
}

export interface CatalogSelfCheck {
  operatorCount: number;
  totalInputs: number;
  totalOutputs: number;
  t3InputsMissingCs: number;
  csInputsMissingT3: number;
  operatorsWithZeroOutputs: number;
  multiInputCount: number;
  mappedEnumInputCount: number;
  nativeEnumInputCount: number;
  unresolvedMappedEnumInputCount: number;
  anomalyCount: number;
  connectionOnlyTypeCount: number;
  valueTypeCount: number;
  unknownTypeInputs: Array<{ operator: string; input: string; type: string }>;
  invalidNativeEnumDefaults: Array<{
    operator: string;
    input: string;
    defaultValue: unknown;
    enumType: string;
  }>;
  mismatchSamples?: {
    t3WithoutCs: string[];
    csWithoutT3: string[];
    zeroOutputOps: string[];
  };
}

export interface OperatorCatalogData {
  tixlVersion: string;
  builtAt: string;
  sourceTag?: string;
  typeRegistry: Record<string, TypeRegistrationEntry>;
  nativeEnums: Record<string, EnumDefinition>;
  operators: CatalogOperator[];
  selfCheck: CatalogSelfCheck;
}
