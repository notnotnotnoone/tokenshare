// Project sync: the borrower's files, unsaved ones included, travel to the lender and back through
// hidden refs (refs/tokenshare/<session>) on the project's own git remote.
export { BACKUP_REF, describeApplied, type Applied } from "./apply";
export { borrowerSync, findProject, type BorrowerSync, type Project } from "./borrower";
export { copiesDir, insideCopy, lenderCopies, sweepCopies, type CopyRequest, type LenderCopies } from "./lender";
export { checkRemoteUrl, isSessionId, shadowRefName, withoutCredentials } from "./remote";
export { SyncError, type SyncOptions } from "./run";
export { type CopyGit, type GitChange } from "./workspace";
