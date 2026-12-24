import { describe, expect, it } from "vitest";
import type { IssueThreadInteraction } from "@paperclipai/shared";
import { matrixInteractionAcceptsReply, matrixPromptText, parseMatrixReply } from "./interactions.js";

const interaction = (kind: string, payload: Record<string, unknown>) =>
  ({ id: "i", kind, status: "pending", title: null, summary: null, payload: { version: 1, ...payload } }) as unknown as IssueThreadInteraction;
const option = (id: string) => ({ id, label: id.toUpperCase() });
const question = (id: string, extra: Record<string, unknown> = {}) => ({
  id, prompt: `Pick ${id}`, selectionMode: "single", required: true, options: [option("a"), option("b")], ...extra,
});

describe("Matrix question replies", () => {
  const single = interaction("ask_user_questions", { questions: [question("q")] });

  it("reads numbers and labels anywhere, but free text only where it is clearly an answer", () => {
    expect(parseMatrixReply(single, "2", false)).toEqual({ type: "answers", answers: [{ questionId: "q", optionIds: ["b"] }] });
    expect(parseMatrixReply(single, "a", false)).toEqual({ type: "answers", answers: [{ questionId: "q", optionIds: ["a"] }] });
    expect(parseMatrixReply(single, "Neither of these", false)).toBeNull();
    expect(parseMatrixReply(single, "Neither of these", true)).toEqual({
      type: "answers", answers: [{ questionId: "q", optionIds: [], otherText: "Neither of these" }],
    });
    expect(parseMatrixReply(single, "3", false)).toMatchObject({ type: "invalid" });
    expect(parseMatrixReply(single, "1, 2", false)).toMatchObject({ type: "invalid" });
    expect(parseMatrixReply(single, "skip", false)).toMatchObject({ type: "invalid" });
  });

  it("reads several answers from one message", () => {
    const several = interaction("ask_user_questions", {
      questions: [question("one", { selectionMode: "multi" }), question("two", { required: false }), question("three")],
    });
    expect(parseMatrixReply(several, "1: 1, 2\n3: my own words", false)).toEqual({
      type: "answers",
      answers: [
        { questionId: "one", optionIds: ["a", "b"] },
        { questionId: "three", optionIds: [], otherText: "my own words" },
      ],
    });
    expect(parseMatrixReply(several, "1: 1", false)).toMatchObject({ type: "invalid", message: expect.stringContaining("Question 3") });
    expect(parseMatrixReply(several, "What does this mean?", true)).toBeNull();
  });

  it("does not mistake conversation for an approval or a rejection", () => {
    const approval = interaction("request_confirmation", { prompt: "Send it?" });
    expect(parseMatrixReply(approval, "1", false)).toEqual({ type: "accept" });
    expect(parseMatrixReply(approval, "2 too early", false)).toEqual({ type: "reject", reason: "too early" });
    expect(parseMatrixReply(approval, "no", false)).toEqual({ type: "reject", reason: "" });
    for (const remark of ["yes but change the title first", "No idea, what is it?", "2nd draft looks better", "1 more thing"])
      expect(parseMatrixReply(approval, remark, true)).toBeNull();
  });

  it("enforces selection limits and keeps task choices to the listed tasks", () => {
    const checkbox = interaction("request_checkbox_confirmation", {
      prompt: "Which?", options: [option("a"), option("b"), option("c")], minSelected: 1, maxSelected: 2, defaultSelectedOptionIds: ["c"],
    });
    expect(parseMatrixReply(checkbox, "accept", false)).toEqual({ type: "accept", selectedOptionIds: ["c"] });
    expect(parseMatrixReply(checkbox, "none", false)).toMatchObject({ type: "invalid" });
    expect(parseMatrixReply(checkbox, "1 2 3", false)).toMatchObject({ type: "invalid" });
    const tasks = interaction("suggest_tasks", {
      tasks: [{ clientKey: "hidden", title: "Hidden", hiddenInPreview: true }, { clientKey: "x", title: "X" }],
    });
    expect(parseMatrixReply(tasks, "1", false)).toEqual({ type: "accept", selectedClientKeys: ["x"] });
    expect(parseMatrixReply(tasks, "2", false)).toMatchObject({ type: "invalid" });
  });

  it("keeps sensitive reviews in Paperclip", () => {
    for (const payload of [{ toolAction: {} }, { secretProposal: {} }, { connectionAuthorization: {} }, { target: { type: "issue_document" } }]) {
      const review = interaction("request_confirmation", { prompt: "Allow?", ...payload });
      expect(matrixInteractionAcceptsReply(review)).toBe(false);
      expect(parseMatrixReply(review, "1", true)).toBeNull();
      expect(matrixPromptText(review, "Allow?", "https://paperclip.example/t")).toBe("Allow?\n\n[Open in Paperclip](https://paperclip.example/t)");
    }
  });
});
