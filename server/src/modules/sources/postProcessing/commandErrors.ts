import {HttpError} from '../../routeUtils/common.js';
export class SourceProcessingInputError extends HttpError {}
export class ScheduledSourceRuleChangedError extends HttpError {
  constructor() {
    super(409, "Scheduled source processing rule changed before the run started");
  }
}
export class BoundSourceRuleChangedError extends HttpError {
  constructor() {
    super(409, "Source post-processing rule or its Project binding has changed");
  }
}
