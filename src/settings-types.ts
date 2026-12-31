export type ConversionMode = "off" | "auto" | "aggressive";
export type CalcFormat = "fraction" | "decimal";
export type SvgFolderMode = "obsidian-default" | "custom";

export interface MathFlowSettings {
  conversionMode: ConversionMode;
  convertShortcut: string;
  showConvertibleUnderline: boolean;
  customAliases: string;
  enableAdaptiveLearning: boolean;
  svgFolderMode: SvgFolderMode;
  svgCustomFolder: string;
  enableHaptics: boolean;
  enableInlineCalc: boolean;
  defaultCalcFormat: CalcFormat;
}

export const DEFAULT_SETTINGS: MathFlowSettings = {
  conversionMode: "auto",
  convertShortcut: "Alt-Space",
  showConvertibleUnderline: true,
  customAliases: "",
  enableAdaptiveLearning: true,
  svgFolderMode: "obsidian-default",
  svgCustomFolder: "assets/math-figures",
  enableHaptics: true,
  enableInlineCalc: true,
  defaultCalcFormat: "fraction"
};
