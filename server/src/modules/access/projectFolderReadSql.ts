/**
 * Project-inherited Project Folder read access.
 *
 * A Project Folder has no owner, visibility, membership, or access-level
 * authority of its own — it inherits its owning Project's ACL completely.
 */
export function projectFolderReadAccessSql(input: {
  spaceExpr: string;
  projectFolderExpr: string;
  userExpr: string;
}): string {
  const { spaceExpr, projectFolderExpr, userExpr } = input;
  return `EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(${userExpr}) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = ${projectFolderExpr} AND read_folder.space_id = ${spaceExpr})`;
}
