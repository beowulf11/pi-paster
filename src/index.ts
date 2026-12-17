import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readClipboardImage } from "./clipboard.ts";
import { registerImageCompressionCommand } from "./compress.ts";
import { type PasterConfig, resolvePasterConfig } from "./config.ts";
import { PasterEditor } from "./editor.ts";
import {
  appendImagePathContext,
  describeReject,
  imagesForTextOptimized,
  replaceImagePathsInText,
} from "./image-utils.ts";
import {
  CursorImagePreviewWidget,
  ImageCompressionReportMessage,
  ImagePreviewMessage,
} from "./preview.ts";
import { AttachmentStore } from "./store.ts";
import { createImagePasteTerminalInputHandler } from "./terminal-input.ts";
import type {
  ImageAttachment,
  ImageCompressionReportDetails,
  PasterPreviewDetails,
} from "./types.ts";

export * from "./clipboard.ts";
export * from "./compress.ts";
export * from "./optimize-image.ts";
export * from "./config.ts";
export * from "./editor.ts";
export * from "./image-utils.ts";
export * from "./preview.ts";
export * from "./store.ts";
export * from "./terminal-input.ts";
export * from "./types.ts";

export function createPaster(config: PasterConfig = {}): (pi: ExtensionAPI) => void {
  return (pi) => paster(pi, config);
}

export default function paster(pi: ExtensionAPI, config: PasterConfig = {}): void {
  const resolvedConfig = resolvePasterConfig(config);
  const store = new AttachmentStore();
  registerImageCompressionCommand(pi, resolvedConfig.imageCompression);
  let pendingPreview: ImageAttachment[] = [];
  let activeEditor: PasterEditor | undefined;
  let unsubscribeTerminalInput: (() => void) | undefined;

  pi.registerMessageRenderer<ImageCompressionReportDetails>(
    "paster-image-compress-report",
    (message, options, theme) => {
      const details = message.details;
      if (!details) return undefined;
      return new ImageCompressionReportMessage(
        details,
        {
          background: (text) => theme.bg("toolSuccessBg", text),
          title: (text) => theme.fg("toolTitle", theme.bold(text)),
          muted: (text) => theme.fg("muted", text),
        },
        options.expanded,
      );
    },
  );

  pi.registerMessageRenderer<PasterPreviewDetails>("paster-preview", (message, options, theme) => {
    const placeholders = message.details?.placeholders ?? [];
    const attachments = store
      .list()
      .filter((attachment) => placeholders.includes(attachment.placeholder));
    if (attachments.length === 0) return undefined;
    return new ImagePreviewMessage(
      attachments,
      {
        fallbackColor: (text) => theme.fg("muted", text),
        background: (text) => theme.bg("toolSuccessBg", text),
        title: (text) => theme.fg("toolTitle", theme.bold(text)),
        muted: (text) => theme.fg("muted", text),
      },
      { expanded: options.expanded, style: resolvedConfig.submittedPreviewStyle },
    );
  });

  pi.on("session_start", (_event, ctx) => {
    store.clear();
    pendingPreview = [];
    if (!ctx.hasUI) return;

    unsubscribeTerminalInput?.();
    unsubscribeTerminalInput = undefined;
    activeEditor?.clearCursorPreview();
    activeEditor = undefined;
    ctx.ui.setWidget("paster-cursor-preview", undefined, { placement: "aboveEditor" });

    if (!resolvedConfig.customEditor.enabled) {
      unsubscribeTerminalInput = ctx.ui.onTerminalInput(
        createImagePasteTerminalInputHandler({
          cwd: ctx.cwd,
          store,
          notify: (message) => ctx.ui.notify(message, "warning"),
        }),
      );
      return;
    }

    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      activeEditor = new PasterEditor(tui, theme, keybindings, {
        cwd: ctx.cwd,
        store,
        notify: (message) => ctx.ui.notify(message, "warning"),
        deletePlaceholderAsBlock: resolvedConfig.customEditor.deletePlaceholderAsBlock,
        pasteClipboardImage: () => {
          const result = readClipboardImage();
          if (!result.ok) {
            if (result.reason !== "empty" && result.reason !== "unsupported-platform") {
              ctx.ui.notify("paster: clipboard image could not be attached", "warning");
            }
            return undefined;
          }
          return store.add(result.image);
        },
        setCursorPreview: (attachment) => {
          if (!resolvedConfig.customEditor.showImagePreview) return;
          ctx.ui.setWidget(
            "paster-cursor-preview",
            attachment
              ? (_tui, widgetTheme) =>
                  new CursorImagePreviewWidget(attachment, {
                    title: (text) => widgetTheme.fg("accent", text),
                    muted: (text) => widgetTheme.fg("muted", text),
                    accent: (text) => widgetTheme.fg("accent", text),
                  })
              : undefined,
            { placement: "aboveEditor" },
          );
        },
      });
      return activeEditor;
    });
  });

  pi.on("session_shutdown", (_event, ctx) => {
    pendingPreview = [];
    if (ctx.hasUI) {
      unsubscribeTerminalInput?.();
      unsubscribeTerminalInput = undefined;
      activeEditor?.clearCursorPreview();
      activeEditor = undefined;
      ctx.ui.setWidget("paster-cursor-preview", undefined, { placement: "aboveEditor" });
      ctx.ui.setEditorComponent(undefined);
    }
    store.clear();
  });

  function previewMessage(attachments: ImageAttachment[]) {
    const placeholders = attachments.map((attachment) => attachment.placeholder);
    return {
      customType: "paster-preview",
      content: `(attachment preview: ${placeholders.join(", ")})`,
      display: true,
      details: { placeholders },
    };
  }

  pi.on("input", async (event, ctx) => {
    if (event.source === "extension") return { action: "continue" as const };
    if (ctx.hasUI) {
      activeEditor?.clearCursorPreview();
    }

    let attachments = store.matchingPlaceholders(event.text);
    let text = event.text;

    // Another extension can replace the editor component after session_start,
    // which takes paster's clipboard handler with it. Pi's built-in paste then
    // leaves a temp image path in the draft. Convert that path on submit so the
    // image still reaches the model.
    if (attachments.length === 0) {
      const converted = replaceImagePathsInText(text, {
        cwd: ctx.cwd,
        store,
        onReject: (result) =>
          describeReject(result, (message) => ctx.ui.notify(message, "warning")),
      });
      if (converted.replaced > 0) {
        text = converted.text;
        attachments = converted.accepted;
      }
    }
    if (attachments.length === 0) return { action: "continue" as const };

    if (ctx.isIdle()) {
      pendingPreview = attachments;
    } else {
      // Queued steer/follow-up messages do not fire before_agent_start when they are
      // later delivered by the running agent, so enqueue the preview alongside them now.
      pi.sendMessage(previewMessage(attachments), { deliverAs: "followUp" });
    }

    // Optimize images on-submit so we never exceed Anthropic's 5 MB/image or
    // 32 MB/request caps. Per-attachment caching means each image is only
    // resized/recompressed once across the whole session.
    const images = await imagesForTextOptimized(store, text, event.images);
    const transformedText = resolvedConfig.includeImagePathsInPrompt
      ? appendImagePathContext(text, attachments)
      : text;

    return {
      action: "transform" as const,
      text: transformedText,
      images,
    };
  });

  pi.on("before_agent_start", () => {
    if (pendingPreview.length === 0) return;
    const message = previewMessage(pendingPreview);
    pendingPreview = [];
    return { message };
  });
}
