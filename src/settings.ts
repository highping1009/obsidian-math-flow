import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type MathFlowPlugin from "./main";
import { CalcFormat, ConversionMode, SvgFolderMode } from "./settings-types";

export class MathFlowSettingTab extends PluginSettingTab {
  plugin: MathFlowPlugin;

  constructor(app: App, plugin: MathFlowPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    // --- Group A: Formula Conversion ---
    new Setting(containerEl).setName("公式轉換").setHeading();

    // 1. Auto-Conversion Mode
    new Setting(containerEl)
      .setName("自動轉換模式")
      .setDesc("關閉：僅手動按快捷鍵轉換｜自動：高機率自動轉，中機率顯示淡底線待命｜激進：全面自動辨識。")
      .addDropdown((dd) =>
        dd
          .addOption("off", "關閉 (Off)")
          .addOption("auto", "自動 (Auto，預設)")
          .addOption("aggressive", "激進 (Aggressive)")
          .setValue(this.plugin.settings.conversionMode)
          .onChange(async (val) => {
            this.plugin.settings.conversionMode = val as ConversionMode;
            await this.plugin.saveSettings();
          })
      );

    // 2. Native Obsidian Hotkeys (Convert/Cycle + Inline Geometry)
    const hm = (this.app as unknown as {
      hotkeyManager?: { printHotkeyForCommand?: (id: string) => string };
      setting?: {
        openTabById?: (id: string) => void;
        activeTab?: { setQuery?: (q: string) => void; searchComponent?: { setValue?: (v: string) => void } };
      };
    });
    const convertKey = hm.hotkeyManager?.printHotkeyForCommand?.("math-flow:convert-or-cycle") || "未設定";
    const geoKey = hm.hotkeyManager?.printHotkeyForCommand?.("math-flow:insert-inline-geometry") || "未設定";

    new Setting(containerEl)
      .setName("快捷鍵設定（Obsidian 原生）")
      .setDesc(`轉換／輪換候選：${convertKey}　｜　原地插入幾何畫區：${geoKey}。點擊右側按鈕可直接在 Obsidian 原生快捷鍵頁面自訂。`)
      .addButton((btn) =>
        btn.setButtonText("前往快捷鍵設定").onClick(() => {
          hm.setting?.openTabById?.("hotkeys");
          setTimeout(() => {
            const tab = hm.setting?.activeTab;
            tab?.setQuery?.("Math Flow");
            tab?.searchComponent?.setValue?.("Math Flow");
          }, 50);
        })
      );

    // 3. Convertible Hint Underline
    new Setting(containerEl)
      .setName("可轉換提示底線")
      .setDesc("游標停在尚未自動轉換的中置信度詞彙上時，顯示半透明圓角細底線提示。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showConvertibleUnderline)
          .onChange(async (val) => {
            this.plugin.settings.showConvertibleUnderline = val;
            await this.plugin.saveSettings();
          })
      );

    // 4. Custom Aliases
    new Setting(containerEl)
      .setName("個人自訂詞彙別名")
      .setDesc("每行一條宣告，例如：同胚 = \\cong, \\simeq 或 有向角 = \\measuredangle $1")
      .addTextArea((area) => {
        area
          .setPlaceholder("同胚 = \\cong, \\simeq\n有向角 = \\measuredangle $1")
          .setValue(this.plugin.settings.customAliases)
          .onChange(async (val) => {
            this.plugin.settings.customAliases = val;
            await this.plugin.saveSettings();
          });
        area.inputEl.rows = 4;
        area.inputEl.style.width = "100%";
        area.inputEl.style.fontFamily = "var(--font-monospace)";
      });

    // 5. Local Adaptive Learning + Reset / Unsuppress
    const suppressed = this.plugin.ranker.listSuppressed();
    const adaptiveDesc =
      suppressed.length > 0
        ? `記錄候選偏好排序與誤觸抑制。目前已被抑制的詞彙：${suppressed.join("、")}`
        : "記錄候選偏好排序與 Backspace 誤觸抑制（純本地儲存）。";

    const adaptiveSetting = new Setting(containerEl)
      .setName("本地自適應學習")
      .setDesc(adaptiveDesc)
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.enableAdaptiveLearning)
          .onChange(async (val) => {
            this.plugin.settings.enableAdaptiveLearning = val;
            await this.plugin.saveSettings();
          })
      );

    if (suppressed.length > 0) {
      adaptiveSetting.addButton((btn) =>
        btn.setButtonText("解除全部抑制").onClick(async () => {
          for (const word of suppressed) this.plugin.ranker.unsuppress(word);
          await this.plugin.saveSettings();
          new Notice("已解除全部抑制詞彙");
          this.display();
        })
      );
    }

    adaptiveSetting.addButton((btn) =>
      btn.setButtonText("重設記憶").onClick(async () => {
        this.plugin.ranker.resetAll();
        await this.plugin.saveSettings();
        new Notice("已重設本地自適應學習記憶");
        this.display();
      })
    );

    // --- Group B: In-Document Geometry ---
    new Setting(containerEl).setName("文件內幾何繪圖").setHeading();

    // 6. GoodNotes-style Hold-to-Shape & Adjust
    new Setting(containerEl)
      .setName("停頓自動成形（類 GoodNotes）")
      .setDesc("畫線或畫圓時停留約 0.38 秒即自動吸附成形並微震動，不放手繼續滑動即可即時微調線段或圓半徑。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.enableHoldToShape)
          .onChange(async (val) => {
            this.plugin.settings.enableHoldToShape = val;
            await this.plugin.saveSettings();
          })
      );

    // 7. SVG Storage Location
    new Setting(containerEl)
      .setName("SVG 圖檔存放位置")
      .setDesc("預設隱藏於所屬筆記目錄下的 .math-flow/<筆記名>/，不會出現在 Obsidian 檔案列表中。")
      .addDropdown((dd) =>
        dd
          .addOption("hidden-beside-note", "隱藏於所屬筆記底下（預設，不顯示於儲存庫）")
          .addOption("obsidian-default", "跟隨 Obsidian 預設附件設定")
          .addOption("custom", "指定子資料夾")
          .setValue(this.plugin.settings.svgFolderMode)
          .onChange(async (val) => {
            this.plugin.settings.svgFolderMode = val as SvgFolderMode;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if (this.plugin.settings.svgFolderMode === "custom") {
      new Setting(containerEl)
        .setName("自訂 SVG 子資料夾路徑")
        .setDesc("相對於 Vault 根目錄，例如 assets/math-figures")
        .addText((text) =>
          text
            .setPlaceholder("assets/math-figures")
            .setValue(this.plugin.settings.svgCustomFolder)
            .onChange(async (val) => {
              this.plugin.settings.svgCustomFolder = val.trim() || "assets/math-figures";
              await this.plugin.saveSettings();
            })
        );
    }

    // 7. macOS Trackpad Haptic Feedback (shown on macOS only)
    if (process.platform === "darwin") {
      const status = this.plugin.haptic.getStatus();
      const statusLabel =
        status === "ready"
          ? "狀態：已就緒"
          : status === "disabled"
            ? "狀態：已停用"
            : "狀態：尚未編譯本機 Helper（點擊右側按鈕一鍵編譯）";

      new Setting(containerEl)
        .setName("macOS 觸控板微震動")
        .setDesc(`幾何辨識落定與磁吸交點時觸發 Force Touch 微震動。${statusLabel}`)
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.enableHaptics)
            .onChange(async (val) => {
              this.plugin.settings.enableHaptics = val;
              await this.plugin.saveSettings();
              this.display();
            })
        )
        .addButton((btn) =>
          btn.setButtonText("編譯 Helper").onClick(async () => {
            btn.setDisabled(true);
            btn.setButtonText("編譯中…");
            const res = await this.plugin.haptic.compileHelper();
            if (res.ok) {
              new Notice("macOS 微震動 Helper 編譯完成");
              this.plugin.haptic.pulse("alignment");
            } else {
              new Notice(`編譯失敗：${res.error}`);
            }
            this.display();
          })
        );
    }

    // --- Group C: Inline Arithmetic ---
    new Setting(containerEl).setName("行內四則速算").setHeading();

    // 8. Inline Arithmetic Toggle + Default Format
    new Setting(containerEl)
      .setName("行內 = 四則速算")
      .setDesc("純數值算式後輸入 = 時浮出幽靈字答案（按 Tab 寫入，⌥+= 切換分數／小數）。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.enableInlineCalc)
          .onChange(async (val) => {
            this.plugin.settings.enableInlineCalc = val;
            await this.plugin.saveSettings();
          })
      )
      .addDropdown((dd) =>
        dd
          .addOption("fraction", "精確分數優先")
          .addOption("decimal", "近似小數優先")
          .setValue(this.plugin.settings.defaultCalcFormat)
          .onChange(async (val) => {
            this.plugin.settings.defaultCalcFormat = val as CalcFormat;
            await this.plugin.saveSettings();
          })
      );
  }
}
