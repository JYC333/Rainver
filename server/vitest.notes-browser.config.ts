import { defineConfig } from "vitest/config";
import base from "./vitest.config.js";

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    projects: undefined,
    globalSetup: ["./test/setupIntegration.ts"],
    setupFiles: ["./test/support/sqlCapture.ts"],
    include: ["test/notesBrowser.browser.ts", "test/noteMetadata.browser.ts", "test/noteFolders.browser.ts", "test/noteMarkdown.browser.ts", "test/notesNginx.browser.ts", "test/notesSignInProxy.browser.ts", "test/projectWorkDocsBrowser.browser.ts", "test/projectWorkDocsSharing.browser.ts", "test/projectNotesTree.browser.ts", "test/readingNotes.browser.ts", "test/readerQuestions.browser.ts"],
    maxWorkers: 1,
    // A save behind a full page refresh takes longer than the 1 s default when the machine is busy.
    expect: { ...base.test?.expect, poll: { timeout: 10_000 } },
  },
});
