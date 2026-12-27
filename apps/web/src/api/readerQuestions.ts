import type { OperationInput, OperationOutput, ReaderQuestionAnswer, ReaderQuestionPreview, ReaderQuestionPreviewResult } from '@rainver/protocol'
import { operationAt } from './operations'
import type { RequestOptions } from './transport'
import { get, post } from './transport'

const of = (questionId: string, action = '') => `/reader/questions/${encodeURIComponent(questionId)}${action}`

/**
 * What a person asks a model about a PDF. The requests belong to the Space of the document; the answer is written in the
 * person's Personal Space (`answer_space_id`), where its live text is followed as that of any Run.
 */
export const readerQuestionsApi = {
  /** What would be sent and who would answer. Sends nothing to a model. */
  preview: (body: ReaderQuestionPreview, options: RequestOptions) => post<ReaderQuestionPreviewResult>('/reader/questions/preview', body, options),
  ask: (body: OperationInput<'reader.question.ask'>, key: string, options: RequestOptions) =>
    operationAt<OperationOutput<'reader.question.ask'>>('POST', '/reader/questions', body, key, options),
  answer: (questionId: string, options: RequestOptions) => get<ReaderQuestionAnswer>(of(questionId), options),
  /** Takes the question and its answer off the server. 409 `reader_question_working` while it is still being answered. */
  forget: (questionId: string, options: RequestOptions) => operationAt<OperationOutput<'reader.question.forget'>>('POST', of(questionId, '/forget'), {}, crypto.randomUUID(), options),
  save: ({ question_id, ...body }: OperationInput<'reader.answer.save'>, key: string, options: RequestOptions) =>
    operationAt<OperationOutput<'reader.answer.save'>>('POST', of(question_id, '/save'), body, key, options),
}
