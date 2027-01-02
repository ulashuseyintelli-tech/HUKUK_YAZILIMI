import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

/** D09-8: alacak kalemi panelinin ekran metinleri "metadata", "cutover" gibi teknik sözcük taşımaz. */
it.each(["src/app/(dashboard)/cases/[id]/page.tsx", "src/components/claim-item/ClaimItemPanel.tsx"])("%s: ekran metni düz Türkçe", (path) => {
  const source = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/console\.\w+\([^\n]*\n/g, "");
  expect(source).not.toMatch(/cutover tamam|[>"] ?[^<>"{}=]*\bMetadata [a-zçğıöşü]/);
});
