import { describe, expect, test } from "vitest";
import { isBlockedReport } from "../shared/tasks.js";

describe("blocked handbacks", () => {
  test.each([
    "---\n\n**BLOCKED**: missing authority",
    "Đã hoàn tất read-only readiness evidence, production vẫn **NO-GO**.",
    "Package-only run passed.\n\nProduction vẫn **BLOCKED**: thiếu rollback reference.",
    "Kết quả kiểm tra\n\nStatus: BLOCKED",
  ])("recognizes the current outcome: %s", (report) => {
    expect(isBlockedReport(report)).toBe(true);
  });

  test.each([
    "Previously BLOCKED; now verified and ready.",
    "Đã xử lý lỗi NO-GO trước đây.\nSTATUS: READY_FOR_REVIEW",
    "Example:\n```\nBLOCKED: example only\n```\nREADY_FOR_REVIEW",
    "> BLOCKED: old report\n\nDONE",
    "Production vẫn BLOCKED ở lượt trước.\nSTATUS: READY_FOR_REVIEW",
  ])("does not mistake history or quoted examples for the result: %s", (report) => {
    expect(isBlockedReport(report)).toBe(false);
  });
});
