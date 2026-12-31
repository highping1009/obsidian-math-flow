export type ConversionMode = "off" | "auto" | "aggressive";
export type CalcFormat = "fraction" | "decimal";
export type SvgFolderMode = "hidden-beside-note" | "obsidian-default" | "custom";

export interface MathFlowSettings {
  conversionMode: ConversionMode;
  showConvertibleUnderline: boolean;
  customAliases: string;
  enableAdaptiveLearning: boolean;
  enableHoldToShape: boolean;
  svgFolderMode: SvgFolderMode;
  svgCustomFolder: string;
  enableHaptics: boolean;
  enableInlineCalc: boolean;
  defaultCalcFormat: CalcFormat;
}

export const DEFAULT_SETTINGS: MathFlowSettings = {
  conversionMode: "auto",
  showConvertibleUnderline: true,
  customAliases: "",
  enableAdaptiveLearning: true,
  enableHoldToShape: true,
  svgFolderMode: "hidden-beside-note",
  svgCustomFolder: "assets/math-figures",
  enableHaptics: true,
  enableInlineCalc: true,
  defaultCalcFormat: "fraction"
};
