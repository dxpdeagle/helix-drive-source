/** Renderer-safe aggregate; byte figures describe the selected group's real
 * local contribution and capacity report, not a reservation of free disk. */
export interface DriveSummary {
  groupId: string;
  name: string;
  role: 'admin' | 'editor' | 'viewer' | 'pending' | 'none';
  memberCount: number;
  onlineCount: number;
  fileCount: number;
  folderCount: number;
  physicalOfferedBytes: number;
  physicalUsedBytes: number;
  logicalAvailableBytes: number;
  replicationFactor: number;
  driveLetter: string | null;
  mounted: boolean;
}
