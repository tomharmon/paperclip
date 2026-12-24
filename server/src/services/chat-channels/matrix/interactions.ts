import type {
  AskUserQuestionsAnswer,
  AskUserQuestionsInteraction,
  AskUserQuestionsQuestion,
  IssueThreadInteraction,
  RequestCheckboxConfirmationInteraction,
  RequestConfirmationInteraction,
  SuggestTasksInteraction,
} from "@paperclipai/shared";
import { nativeSha256 } from "../../native-runtime/canonical.js";

export const MATRIX_INTERACTION_KIND = "matrix_interaction";

export interface MatrixInteractionBinding {
  version: 1;
  interactionId: string;
  publicationId: string;
  sessionGeneration: number;
  expiresAt: string;
}

export type MatrixDecision =
  | { type: "answers"; answers: AskUserQuestionsAnswer[] }
  | { type: "accept"; selectedOptionIds?: string[]; selectedClientKeys?: string[] }
  | { type: "reject"; reason: string }
  /** The reply was meant as an answer but cannot be used. */
  | { type: "invalid"; message: string };

const NUMBERS = /^\d+(?:\s*[,\s]\s*\d+)*\.?$/;

const invalid = (message: string): MatrixDecision => ({ type: "invalid", message });
const numbered = (items: Array<{ label: string; description?: string | null; note?: string }>) =>
  items
    .map((item, index) => `${index + 1}. ${item.label}${item.note ? ` (${item.note})` : ""}${item.description ? `: ${item.description}` : ""}`)
    .join("\n");

function visibleTasks(interaction: SuggestTasksInteraction) {
  return interaction.payload.tasks.filter((task) => !task.hiddenInPreview);
}

/**
 * Matrix has no buttons, so people answer in text. Reviews that authorize a
 * credential, tool, connection, or document stay in Paperclip.
 */
export function matrixInteractionAcceptsReply(interaction: IssueThreadInteraction): boolean {
  switch (interaction.kind) {
    case "ask_user_questions":
      return interaction.payload.questions.length > 0;
    case "request_confirmation":
      return (
        !interaction.payload.toolAction &&
        !interaction.payload.secretProposal &&
        !interaction.payload.connectionAuthorization &&
        interaction.payload.target?.type !== "issue_document"
      );
    case "request_checkbox_confirmation":
      return interaction.payload.options.length > 0 && interaction.payload.target?.type !== "issue_document";
    case "suggest_tasks":
      return visibleTasks(interaction).length > 0;
    case "connection_intent":
      return true;
    default:
      return false;
  }
}

const choices = (question: AskUserQuestionsQuestion) => question.options.filter((option) => !option.freeText);
const allowsText = (question: AskUserQuestionsQuestion) =>
  choices(question).length === 0 || question.allowOther !== false || question.options.some((option) => option.freeText);

function questionText(interaction: AskUserQuestionsInteraction, question: AskUserQuestionsQuestion): string {
  const source = interaction.payload.questionSet?.questions.find((item) => item.id === question.id);
  const options = choices(question);
  return [
    `**${question.prompt}**${question.required === false ? " (optional)" : ""}`,
    question.helpText,
    options.length
      ? numbered(
          options.map((option) => ({
            ...option,
            note: source?.options?.find((item) => item.id === option.id)?.recommended ? "recommended" : undefined,
          })),
        )
      : null,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function instructions(interaction: IssueThreadInteraction): string {
  switch (interaction.kind) {
    case "ask_user_questions": {
      const { questions } = interaction.payload;
      if (questions.length > 1)
        return "Reply with one line per question, such as `1: 2` to choose option 2 for question 1, or `1: your own words` where you can write an answer.";
      const question = questions[0]!;
      const pick = question.selectionMode === "multi" ? "Reply with the numbers you choose, such as `1, 3`" : "Reply with a number";
      const write = "use your client's Reply on this message to write your own answer. In a direct chat you can just type it";
      const skip = question.required === false ? " Reply `skip` to leave it unanswered." : "";
      if (choices(question).length === 0) return `To answer, ${write}.${skip}`;
      return `${pick}${allowsText(question) ? `, or ${write}` : ""}.${skip}`;
    }
    case "request_confirmation":
      return `Reply \`1\` to ${interaction.payload.acceptLabel ?? "accept"} or \`2\` to ${interaction.payload.rejectLabel ?? "reject"}${interaction.payload.rejectRequiresReason ? ", followed by your reason" : ""}.`;
    case "request_checkbox_confirmation": {
      const { minSelected = 0, maxSelected, options, defaultSelectedOptionIds, rejectRequiresReason } = interaction.payload;
      const maximum = maxSelected ?? options.length;
      const bounds = minSelected === maximum ? ` Choose exactly ${minSelected}.` : minSelected > 0 || maximum < options.length ? ` Choose ${minSelected} to ${maximum}.` : "";
      const defaults = defaultSelectedOptionIds?.length ? " Reply `accept` to keep the preselected ones." : "";
      return `Reply with the numbers to select, such as \`1, 3\`, or \`none\`.${bounds}${defaults} Reply \`reject\`${rejectRequiresReason ? " and your reason" : ""} to decline.`;
    }
    case "suggest_tasks":
      return "Reply `all` to create every task, the numbers to create, such as `1, 3`, or `dismiss`.";
    case "connection_intent":
      return "Review the connection in Paperclip, or reply `not now` to decline.";
    default:
      return "";
  }
}

export function matrixPromptText(interaction: IssueThreadInteraction, body: string, taskUrl: string | null): string {
  const link = taskUrl ? `[Open in Paperclip](${taskUrl})` : "You can also respond on the task in Paperclip.";
  if (!matrixInteractionAcceptsReply(interaction)) return `${body}\n\n${link}`;
  const content = [interaction.summary];
  if (interaction.kind === "ask_user_questions") {
    const { questions, questionSet } = interaction.payload;
    content.push(questionSet?.description);
    questions.forEach((question, index) =>
      content.push(questions.length > 1 ? `Question ${index + 1}\n\n${questionText(interaction, question)}` : questionText(interaction, question)),
    );
  } else if (interaction.kind === "request_confirmation") {
    const { prompt, detailsMarkdown, acceptLabel, rejectLabel } = interaction.payload;
    content.push(`**${prompt}**`, detailsMarkdown, numbered([{ label: acceptLabel ?? "Accept" }, { label: rejectLabel ?? "Reject" }]));
  } else if (interaction.kind === "request_checkbox_confirmation") {
    const { prompt, detailsMarkdown, options, defaultSelectedOptionIds } = interaction.payload;
    content.push(
      `**${prompt}**`,
      detailsMarkdown,
      numbered(options.map((option) => ({ ...option, note: defaultSelectedOptionIds?.includes(option.id) ? "preselected" : undefined }))),
    );
  } else if (interaction.kind === "suggest_tasks") {
    content.push(
      `**${interaction.title ?? "Review suggested tasks"}**`,
      numbered(visibleTasks(interaction).map((task) => ({ label: task.title, description: task.description }))),
    );
  } else content.push(body);
  return [...content, instructions(interaction), link].filter((part) => part?.trim()).join("\n\n");
}

/** Null means "not a list of numbers". */
function parseNumbers(value: string, count: number): number[] | "invalid" | null {
  if (!NUMBERS.test(value)) return null;
  const numbers = value.match(/\d+/g)!.map(Number);
  const valid = new Set(numbers).size === numbers.length && numbers.every((number) => number >= 1 && number <= count);
  return valid ? numbers.map((number) => number - 1) : "invalid";
}

function parseQuestion(question: AskUserQuestionsQuestion, value: string, acceptText: boolean): AskUserQuestionsAnswer | string | null {
  if (/^skip\.?$/i.test(value))
    return question.required === false ? { questionId: question.id, optionIds: [] } : "This question needs an answer.";
  const options = choices(question);
  const numbers = options.length ? parseNumbers(value, options.length) : null;
  if (numbers === "invalid") return `Choose a number from 1 to ${options.length}.`;
  if (numbers) {
    if (question.selectionMode === "single" && numbers.length !== 1) return "Choose only one option.";
    return { questionId: question.id, optionIds: numbers.map((index) => options[index]!.id) };
  }
  const exact = options.find((option) => option.label.trim().toLowerCase() === value.toLowerCase());
  if (exact) return { questionId: question.id, optionIds: [exact.id] };
  if (!acceptText) return null;
  if (!allowsText(question)) return `Choose a number from 1 to ${options.length}.`;
  const freeText = question.options.find((option) => option.freeText);
  return { questionId: question.id, optionIds: freeText ? [freeText.id] : [], otherText: value };
}

function parseQuestions(interaction: AskUserQuestionsInteraction, value: string, direct: boolean): MatrixDecision | null {
  const { questions } = interaction.payload;
  if (questions.length === 1) {
    const answer = parseQuestion(questions[0]!, value, direct);
    if (answer === null) return null;
    return typeof answer === "string" ? invalid(answer) : { type: "answers", answers: [answer] };
  }
  const lines = value.split("\n").map((line) => line.trim()).filter(Boolean);
  const matches = lines.map((line) => /^(\d+)\s*[:.)]\s*(.+)$/.exec(line));
  if (!matches.length || matches.some((match) => !match))
    return direct && NUMBERS.test(value) ? invalid("Reply with one line per question, such as `1: 2`.") : null;
  const answers = new Map<string, AskUserQuestionsAnswer>();
  for (const match of matches) {
    const question = questions[Number(match![1]) - 1];
    if (!question) return invalid(`There is no question ${match![1]}.`);
    const answer = parseQuestion(question, match![2]!, true);
    if (typeof answer === "string") return invalid(`Question ${match![1]}: ${answer}`);
    answers.set(question.id, answer!);
  }
  const missing = questions.findIndex((question) => question.required !== false && !answers.has(question.id));
  if (missing >= 0) return invalid(`Question ${missing + 1} still needs an answer. Send all your answers in one message.`);
  return { type: "answers", answers: questions.flatMap((question) => answers.get(question.id) ?? []) };
}

function rejection(value: string, requiresReason: boolean | undefined): MatrixDecision {
  const reason = value.trim();
  return requiresReason && !reason ? invalid("A reason is needed. Reply `reject` followed by your reason.") : { type: "reject", reason };
}

function parseConfirmation(interaction: RequestConfirmationInteraction, value: string): MatrixDecision | null {
  const { acceptLabel, rejectLabel, rejectRequiresReason } = interaction.payload;
  const matches = (label: string | null | undefined) => Boolean(label) && value.toLowerCase() === label!.trim().toLowerCase();
  if (/^(?:1|accept|approve|yes)[.!]?$/i.test(value) || matches(acceptLabel)) return { type: "accept" };
  if (matches(rejectLabel)) return rejection("", rejectRequiresReason);
  const second = /^2(?:[\s:,.-]+([\s\S]*))?$/.exec(value) ?? /^(?:reject|decline)(?:[\s:,.-]+([\s\S]*))?$/i.exec(value);
  if (second) return rejection(second[1] ?? "", rejectRequiresReason);
  return /^no[.!]?$/i.test(value) ? rejection("", rejectRequiresReason) : null;
}

function parseCheckbox(interaction: RequestCheckboxConfirmationInteraction, value: string): MatrixDecision | null {
  const { options, minSelected = 0, maxSelected, defaultSelectedOptionIds, rejectRequiresReason } = interaction.payload;
  const rejected = /^(?:reject|decline)(?:[\s:,.-]+([\s\S]*))?$/i.exec(value);
  if (rejected) return rejection(rejected[1] ?? "", rejectRequiresReason);
  let selected: string[];
  if (/^none\.?$/i.test(value)) selected = [];
  else if (/^accept\.?$/i.test(value)) selected = defaultSelectedOptionIds ?? [];
  else {
    const numbers = parseNumbers(value, options.length);
    if (numbers === null) return null;
    if (numbers === "invalid") return invalid(`Choose numbers from 1 to ${options.length}.`);
    selected = numbers.map((index) => options[index]!.id);
  }
  const maximum = maxSelected ?? options.length;
  if (selected.length < minSelected || selected.length > maximum)
    return invalid(minSelected === maximum ? `Choose exactly ${minSelected}.` : `Choose ${minSelected} to ${maximum}.`);
  return { type: "accept", selectedOptionIds: selected };
}

function parseTasks(interaction: SuggestTasksInteraction, value: string): MatrixDecision | null {
  if (/^(?:all|accept)\.?$/i.test(value))
    return { type: "accept", selectedClientKeys: interaction.payload.tasks.map((task) => task.clientKey) };
  const dismissed = /^(?:dismiss|reject)(?:[\s:,.-]+([\s\S]*))?$/i.exec(value);
  if (dismissed) return { type: "reject", reason: dismissed[1]?.trim() ?? "" };
  const tasks = visibleTasks(interaction);
  const numbers = parseNumbers(value, tasks.length);
  if (numbers === null) return null;
  if (numbers === "invalid") return invalid(`Choose numbers from 1 to ${tasks.length}.`);
  return { type: "accept", selectedClientKeys: numbers.map((index) => tasks[index]!.clientKey) };
}

/**
 * Read a reply as an answer. Null means it is an ordinary message for the
 * agent. `direct` is a private chat or an explicit reply to the question; only
 * there is free text taken as an answer.
 */
export function parseMatrixReply(interaction: IssueThreadInteraction, text: string, direct: boolean): MatrixDecision | null {
  const value = text.trim();
  if (!value || !matrixInteractionAcceptsReply(interaction)) return null;
  switch (interaction.kind) {
    case "ask_user_questions":
      return parseQuestions(interaction, value, direct);
    case "request_confirmation":
      return parseConfirmation(interaction, value);
    case "request_checkbox_confirmation":
      return parseCheckbox(interaction, value);
    case "suggest_tasks":
      return parseTasks(interaction, value);
    case "connection_intent":
      return /^(?:not now|decline|dismiss)[.!]?$/i.test(value) ? { type: "reject", reason: "" } : null;
    default:
      return null;
  }
}

/** The saved action must match the answers that were really recorded. */
export function matrixAnswerResult(interaction: Pick<AskUserQuestionsInteraction, "id" | "result">) {
  return {
    code: "matrix_question_answered",
    interactionId: interaction.id,
    answersSha256: nativeSha256(interaction.result?.answers),
  };
}

export function matrixAnswersMatch(interaction: AskUserQuestionsInteraction, result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  return Object.entries(matrixAnswerResult(interaction)).every(([key, value]) => Reflect.get(result, key) === value);
}
