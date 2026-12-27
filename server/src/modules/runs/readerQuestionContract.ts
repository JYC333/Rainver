import type { ReaderQuestionAbout, ReaderQuestionKind, RuntimeSessionConfigSelection } from "@rainver/protocol";
import { objectValue } from "../routeUtils/common.js";

/*
 * What the Run of a question about a PDF is. Pure: the Run, context and Host
 * modules ask it what a Run is without importing how the Reader works.
 */

/** The job that forgets a question that nobody forgot. */
export const QUESTION_FORGET_JOB = "reader_question_forget";

/** Everything the Run keeps of its question. Its text is only in the prompt, which is removed. */
export interface FrozenReaderQuestion {
  document: { space_id: string; version_id: string };
  about: ReaderQuestionAbout;
  kind: ReaderQuestionKind;
  /** Of the anchor that was asked about; an answer is only saved on the same one. */
  place: string | null;
  /** The pages that were sent, counted from 0. Only these are cited. */
  pages: number[];
  image_id: string | null;
  agent_id: string;
  runtime_profile_id: string;
  profile_hash: string;
  model: RuntimeSessionConfigSelection & { value: string };
  /** Of the exact prompt and instruction the Run carries. */
  request_hash: string;
  forgotten: boolean;
}

/** The frozen question of a Run, or null for any other Run. */
export function readerQuestionOf(run: { contract_snapshot_json?: unknown }): FrozenReaderQuestion | null {
  const input = objectValue(objectValue(run.contract_snapshot_json).workflow_input_json).reader_question;
  return input === undefined || input === null ? null : objectValue(input) as unknown as FrozenReaderQuestion;
}
