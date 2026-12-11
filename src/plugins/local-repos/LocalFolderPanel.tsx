import type { ScanFolder } from '../types';
import { formatNumber } from '../shared/utils';
import { IconButton } from '../shared/IconButton';

interface LocalFolderPanelProps {
  folders: ScanFolder[];
  activeFolder: string | null;
  onSelectFolder: (folderPath: string) => void;
  onConfigure: () => void;
}

export function LocalFolderPanel({
  folders,
  activeFolder,
  onSelectFolder,
  onConfigure,
}: LocalFolderPanelProps) {
  return (
    <div class="org-panel">
      <div class="org-panel-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span>Local Folders</span>
        <IconButton icon={<>&#9881;</>} label="Configure folders" onClick={onConfigure} />
      </div>
      <div class="org-list">
        {folders.map((folder) => {
          const label = folder.path.split(/[\\/]/).filter(Boolean).pop() ?? folder.path;
          return (
            <div
              key={folder.path}
              class={`org-item${activeFolder === folder.path ? ' active' : ''}`}
              onClick={() => onSelectFolder(folder.path)}
            >
              <button type="button" class="org-label card-title-btn" title={folder.path}>{label}</button>
              <span class="org-meta">
                {formatNumber(folder.repoCount ?? 0)} repo{(folder.repoCount ?? 0) !== 1 ? 's' : ''}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
