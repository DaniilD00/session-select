// Printable gift card (presentkort): one A5 landscape page, brand colours.
// Built with pdf-lib and the standard PDF fonts, so text is limited to what
// WinAnsi can encode (å/ä/ö/é yes, emoji no); see `printable`.
import { PDFDocument, type PDFFont, type PDFPage, rgb, StandardFonts } from "npm:pdf-lib@1.17.1";
import { GIFT_CARD_LOGO_PNG_BASE64 } from "./giftcardLogo.ts";
import { formatGiftCardCode, printedExpiryDate } from "./giftcards.ts";

export interface GiftCardPrintData {
  code: string; // normalized (no dashes)
  amount: number;
  expiresAt: string; // ISO instant; the printed date is derived from it
  recipientName: string | null;
  senderName: string | null;
  message: string | null;
  language: "sv" | "en";
  venueName: string;
  venueAddress: string;
  siteUrl: string;
}

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 419.53; // A5 landscape
const MARGIN = 36;
const HEADER_HEIGHT = 90;
const MESSAGE_MAX_LINES = 3;

const hex = (value: string) =>
  rgb(
    parseInt(value.slice(1, 3), 16) / 255,
    parseInt(value.slice(3, 5), 16) / 255,
    parseInt(value.slice(5, 7), 16) / 255,
  );

const COLORS = {
  background: hex("#050816"),
  sky: [0x0e, 0xa5, 0xe9],
  violet: [0x8b, 0x5c, 0xf6],
  accent: hex("#22d3ee"),
  white: hex("#ffffff"),
  text: hex("#e2e8f0"),
  muted: hex("#94a3b8"),
  codeBox: hex("#f8fafc"),
  codeText: hex("#0f172a"),
  divider: hex("#1e293b"),
};

const TEXT = {
  sv: {
    title: "PRESENTKORT",
    to: "Till",
    from: "Från",
    code: "KOD",
    validUntil: "Giltigt t.o.m.",
    howTo: "Boka på {site} och ange koden under 'Har du ett presentkort?'",
    amount: (n: number) => `${n} kr`,
  },
  en: {
    title: "GIFT CARD",
    to: "To",
    from: "From",
    code: "CODE",
    validUntil: "Valid until",
    howTo: "Book at {site} and enter the code under 'Do you have a gift card?'",
    amount: (n: number) => `${n} SEK`,
  },
} as const;

// Drops every character the font cannot encode (emoji, CJK, ...) and collapses
// whitespace, so drawing user text can never throw.
function printable(font: PDFFont, text: string): string {
  let out = "";
  for (const ch of text.replace(/\s+/g, " ")) {
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      // not encodable in WinAnsi: skip it
    }
  }
  // dropping a character can leave two spaces next to each other
  return out.replace(/ {2,}/g, " ").trim();
}

function wrapText(font: PDFFont, text: string, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ").filter(Boolean)) {
    const candidate = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    line = word;
    // a single word wider than the column is hard-split
    while (font.widthOfTextAtSize(line, size) > maxWidth && line.length > 1) {
      let cut = line.length - 1;
      while (cut > 1 && font.widthOfTextAtSize(line.slice(0, cut), size) > maxWidth) cut--;
      lines.push(line.slice(0, cut));
      line = line.slice(cut);
    }
  }
  if (line) lines.push(line);
  return lines;
}

// Largest size from `sizes` at which the text fits in `maxLines`; if none does,
// the smallest size with the last line cut and ended with an ellipsis.
function fitLines(font: PDFFont, text: string, sizes: number[], maxWidth: number, maxLines: number) {
  for (const size of sizes) {
    const lines = wrapText(font, text, size, maxWidth);
    if (lines.length <= maxLines) return { size, lines };
  }
  const size = sizes[sizes.length - 1];
  const lines = wrapText(font, text, size, maxWidth).slice(0, maxLines);
  let last = lines[maxLines - 1].replace(/[\s.,;:!?-]+$/, "");
  while (last.length > 1 && font.widthOfTextAtSize(`${last}…`, size) > maxWidth) last = last.slice(0, -1);
  lines[maxLines - 1] = `${last}…`;
  return { size, lines };
}

function drawCentered(page: PDFPage, font: PDFFont, text: string, size: number, y: number, color = COLORS.text) {
  page.drawText(text, { x: (PAGE_WIDTH - font.widthOfTextAtSize(text, size)) / 2, y, size, font, color });
}

function drawHeader(page: PDFPage) {
  // 48 vertical strips from sky blue to violet approximate the CSS gradient.
  const steps = 48;
  const stripWidth = PAGE_WIDTH / steps;
  for (let i = 0; i < steps; i++) {
    const t = i / (steps - 1);
    const [r, g, b] = COLORS.sky.map((from, k) => from + (COLORS.violet[k] - from) * t);
    page.drawRectangle({
      x: i * stripWidth,
      y: PAGE_HEIGHT - HEADER_HEIGHT,
      width: stripWidth + 0.5, // overlap hides hairline seams
      height: HEADER_HEIGHT,
      color: rgb(r / 255, g / 255, b / 255),
    });
  }
}

export async function buildGiftCardPdf(data: GiftCardPrintData): Promise<Uint8Array> {
  const t = TEXT[data.language];
  const pdf = await PDFDocument.create();
  pdf.setTitle(`ReadyPixelGo ${t.title.toLowerCase()}`);
  const page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);

  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const italic = await pdf.embedFont(StandardFonts.HelveticaOblique);
  const mono = await pdf.embedFont(StandardFonts.CourierBold);
  const logo = await pdf.embedPng(GIFT_CARD_LOGO_PNG_BASE64);

  page.drawRectangle({ x: 0, y: 0, width: PAGE_WIDTH, height: PAGE_HEIGHT, color: COLORS.background });
  drawHeader(page);

  const logoHeight = 62;
  const logoDims = logo.scale(logoHeight / logo.height);
  page.drawImage(logo, {
    x: MARGIN - 6,
    y: PAGE_HEIGHT - HEADER_HEIGHT + (HEADER_HEIGHT - logoHeight) / 2,
    width: logoDims.width,
    height: logoDims.height,
  });
  const titleSize = 24;
  page.drawText(t.title, {
    x: PAGE_WIDTH - MARGIN - bold.widthOfTextAtSize(t.title, titleSize),
    y: PAGE_HEIGHT - HEADER_HEIGHT / 2 - titleSize / 3,
    size: titleSize,
    font: bold,
    color: COLORS.white,
  });

  // Amount, and Till / Från / greeting when given.
  const recipient = data.recipientName ? printable(bold, data.recipientName) : "";
  const sender = data.senderName ? printable(bold, data.senderName) : "";
  const message = data.message ? printable(italic, data.message) : "";
  const hasExtras = Boolean(recipient || sender || message);

  const amountText = t.amount(data.amount);
  const amountColumnWidth = hasExtras ? 210 : PAGE_WIDTH - 2 * MARGIN;
  let amountSize = 46;
  while (amountSize > 20 && bold.widthOfTextAtSize(amountText, amountSize) > amountColumnWidth) amountSize--;
  const amountY = 262;
  const amountX = hasExtras
    ? MARGIN
    : (PAGE_WIDTH - bold.widthOfTextAtSize(amountText, amountSize)) / 2;
  page.drawText(amountText, { x: amountX, y: amountY, size: amountSize, font: bold, color: COLORS.accent });

  if (hasExtras) {
    const columnX = MARGIN + amountColumnWidth + 24;
    const columnWidth = PAGE_WIDTH - MARGIN - columnX;
    let y = 292;
    for (const [label, value] of [[t.to, recipient], [t.from, sender]] as const) {
      if (!value) continue;
      const labelText = `${label}: `;
      page.drawText(labelText, { x: columnX, y, size: 12, font: bold, color: COLORS.accent });
      const valueX = columnX + bold.widthOfTextAtSize(labelText, 12);
      let shown = value;
      while (shown.length > 1 && bold.widthOfTextAtSize(shown, 12) > columnWidth - (valueX - columnX)) {
        shown = shown.slice(0, -1);
      }
      page.drawText(shown, { x: valueX, y, size: 12, font: bold, color: COLORS.white });
      y -= 20;
    }
    if (message) {
      const { size, lines } = fitLines(italic, message, [12, 11, 10, 9], columnWidth, MESSAGE_MAX_LINES);
      for (const line of lines) {
        page.drawText(line, { x: columnX, y, size, font: italic, color: COLORS.text });
        y -= size + 4;
      }
    }
  }

  // Code box.
  const boxWidth = 400;
  const boxHeight = 74;
  const boxX = (PAGE_WIDTH - boxWidth) / 2;
  const boxY = 130;
  page.drawRectangle({ x: boxX - 4, y: boxY - 4, width: boxWidth + 8, height: boxHeight + 8, color: COLORS.accent });
  page.drawRectangle({ x: boxX, y: boxY, width: boxWidth, height: boxHeight, color: COLORS.codeBox });
  const codeLabelSize = 8.5;
  const codeLabelWidth = bold.widthOfTextAtSize(t.code, codeLabelSize);
  page.drawText(t.code, {
    x: (PAGE_WIDTH - codeLabelWidth) / 2,
    y: boxY + boxHeight - 17,
    size: codeLabelSize,
    font: bold,
    color: hex("#0c4a6e"),
  });
  const codeText = formatGiftCardCode(data.code);
  const codeSize = 28;
  page.drawText(codeText, {
    x: (PAGE_WIDTH - mono.widthOfTextAtSize(codeText, codeSize)) / 2,
    y: boxY + 20,
    size: codeSize,
    font: mono,
    color: COLORS.codeText,
  });

  drawCentered(
    page,
    bold,
    `${t.validUntil} ${printedExpiryDate(data.expiresAt)}`,
    11,
    boxY - 24,
    COLORS.accent,
  );
  const siteHost = printable(regular, data.siteUrl.replace(/^https?:\/\//, "").replace(/\/+$/, ""));
  drawCentered(page, regular, t.howTo.replace("{site}", `${siteHost}/ronneby`), 9.5, boxY - 42, COLORS.text);

  // Footer.
  page.drawRectangle({ x: MARGIN, y: 66, width: PAGE_WIDTH - 2 * MARGIN, height: 0.8, color: COLORS.divider });
  drawCentered(
    page,
    regular,
    `${printable(regular, data.venueName)}  |  ${printable(regular, data.venueAddress)}`,
    9,
    48,
    COLORS.muted,
  );
  drawCentered(page, regular, siteHost, 9, 34, COLORS.muted);

  return await pdf.save();
}
