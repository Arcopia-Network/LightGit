/** Shared git-core types */

export interface GitSignature {
  name: string;
  email: string;
  /** ISO 8601 */
  date: string;
}

export interface GitCommit {
  sha: string;
  tree: string;
  parents: string[];
  author: GitSignature;
  committer: GitSignature;
  /** Full commit message */
  message: string;
  /** First line of the message */
  title: string;
  /** Message without the first line */
  body: string;
  /** ASCII-armored signature if the commit is signed (gpgsig header) */
  signature: string | null;
  /** The commit object without the gpgsig header (the signed payload) */
  signedPayload: string | null;
}

export type TreeEntryType = 'file' | 'dir' | 'symlink' | 'submodule';

export interface TreeEntry {
  name: string;
  path: string;
  type: TreeEntryType;
  mode: string;
  sha: string;
  /** Blob size in bytes (0 for dirs/submodules) */
  size: number;
}

export interface GitRef {
  name: string;
  /** Full ref name (refs/heads/main) */
  fullName: string;
  sha: string;
  type: 'branch' | 'tag';
}

export interface BranchInfo extends GitRef {
  type: 'branch';
  commit: GitCommit;
  isDefault: boolean;
  /** Commits ahead/behind the default branch */
  ahead?: number;
  behind?: number;
}

export interface TagInfo extends GitRef {
  type: 'tag';
  /** Commit the tag points to (peeled) */
  commitSha: string;
  annotated: boolean;
  message: string;
  tagger: GitSignature | null;
}

export type DiffLineType = 'context' | 'add' | 'del' | 'meta';

export interface DiffLine {
  type: DiffLineType;
  content: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export type FileStatus = 'added' | 'deleted' | 'modified' | 'renamed' | 'copied' | 'type_changed';

export interface DiffFile {
  oldPath: string;
  newPath: string;
  status: FileStatus;
  oldMode: string | null;
  newMode: string | null;
  isBinary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  /** Hunks were omitted because the file exceeded the diff limits */
  truncated: boolean;
}

export interface DiffResult {
  files: DiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  /** Some files were omitted because of max_diff_files */
  truncated: boolean;
}

export interface DiffLimits {
  maxFiles: number;
  maxLines: number;
  maxLineChars: number;
}

export interface BlameLine {
  lineNo: number;
  content: string;
}

export interface BlameRange {
  sha: string;
  author: GitSignature;
  summary: string;
  startLine: number;
  lines: BlameLine[];
}

export interface MergeResult {
  clean: boolean;
  /** Tree sha of the merge result (when clean) */
  tree: string | null;
  conflicts: string[];
}
