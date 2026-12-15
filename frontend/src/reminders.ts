// Calendar reminders for an active loan: one event at the due time and one at
// the end of the grace window. Generated in the browser as an iCalendar file
// (RFC 5545), with no network request.

export type LoanReminderInput = {
  id: string;
  sample: boolean;
  dueAt: bigint;
  graceMs: number;
  principalLabel: string;
  lenderRepaymentLabel: string;
  feeLabel: string | null;
  totalRepaymentLabel: string;
  collateralLabel: string;
  unitLabel: string;
};

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

function icsTime(ms: number): string {
  const iso = new Date(ms).toISOString(); // 2026-12-15T09:00:00.000Z
  return iso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** Fold a content line at 75 octets, continuing with CRLF + space. */
function foldIcsLine(line: string): string {
  const encoder = new TextEncoder();
  const parts: string[] = [];
  let current = "";
  let octets = 0;
  for (const char of line) {
    const size = encoder.encode(char).length;
    if (octets + size > 73 && current !== "") {
      parts.push(current);
      current = ` ${char}`;
      octets = 1 + size;
    } else {
      current += char;
      octets += size;
    }
  }
  parts.push(current);
  return parts.join("\r\n");
}

function eventLines(
  uid: string,
  startMs: number,
  endMs: number,
  stamp: string,
  summary: string,
  description: string,
): string[] {
  return [
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${stamp}`,
    `DTSTART:${icsTime(startMs)}`,
    `DTEND:${icsTime(endMs)}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    `DESCRIPTION:${escapeIcsText(description)}`,
    "END:VEVENT",
  ];
}

/** Build the .ics text for one active loan. */
export function buildLoanReminderIcs(input: LoanReminderInput): string {
  const dueMs = Number(input.dueAt);
  const graceEndMs = dueMs + input.graceMs;
  const stamp = icsTime(Date.now());
  const safeId = input.id.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80);
  const prefix = input.sample ? "[Sample] " : "";
  const contextLines = [
    `${prefix}Latch loan reference: ${input.id}`,
    `Principal: ${input.principalLabel}`,
    `Repayment to the lender: ${input.lenderRepaymentLabel}`,
    ...(input.feeLabel === null
      ? []
      : [`Protocol fee (paid on top): ${input.feeLabel}`, `Total repayment: ${input.totalRepaymentLabel}`]),
    `Collateral: ${input.collateralLabel}`,
    `Collateral unit: ${input.unitLabel}`,
  ];
  const context = contextLines.join("\n");
  const dueDescription =
    `${context}\n\n` +
    "Repayment is due at this time. Repaying before the end of the grace window returns the collateral. " +
    "After the grace window the lender can claim the collateral.";
  const graceDescription =
    `${context}\n\n` +
    "The grace window ends at this time. Repay strictly before this deadline to recover the collateral. " +
    "After this time the lender can claim the collateral.";
  const endDue = dueMs + 15 * 60_000;
  const endGrace = graceEndMs + 15 * 60_000;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Latch Protocol//Loan reminders//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    ...eventLines(
      `latch-${safeId}-due@latch.local`,
      dueMs,
      endDue,
      stamp,
      `${prefix}Latch loan due — ${input.totalRepaymentLabel}`,
      dueDescription,
    ),
    ...eventLines(
      `latch-${safeId}-grace@latch.local`,
      graceEndMs,
      endGrace,
      stamp,
      `${prefix}Latch grace window ends — last time to repay`,
      graceDescription,
    ),
    "END:VCALENDAR",
  ];
  return lines.map(foldIcsLine).join("\r\n") + "\r\n";
}

/** Download the reminder file. Safe to call from a click handler. */
export function downloadLoanReminder(input: LoanReminderInput): void {
  const ics = buildLoanReminderIcs(input);
  const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const safeId = input.id.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40);
  const link = document.createElement("a");
  link.href = url;
  link.download = `latch-loan-${safeId || "reminder"}.ics`;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
