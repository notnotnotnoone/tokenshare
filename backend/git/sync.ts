// Project sync: the borrower's files, unsaved ones included, travel to the lender and back. They go
// straight between the two computers, or, with a version before 0.7.0 on the other side, through
// hidden refs (refs/tokenshare/<session>) on the project's own git remote.
export { BACKUP_REF, describeApplied, type Applied } from "./apply";
export { borrowerSync, findProject, type BorrowerSync, type Project } from "./borrower";
export { copiesDir, insideCopy, lenderCopies, sweepCopies, type CopyRequest, type LenderCopies } from "./lender";
export { chunksOf, PackInbox, type DirectProject, type PackFile, type ProjectLink } from "./pack";
export { checkRemoteUrl, isSessionId, shadowRefName, withoutCredentials } from "./remote";
export { SyncError, type SyncOptions } from "./run";
export { objectsOf, type CopyGit, type GitChange } from "./workspace";
