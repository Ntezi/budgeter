import React from 'react';
import { Text, View } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { AppButton } from '@/components/ui/AppButton';
import { DropdownField } from '@/components/ui/DropdownField';
import { useWorkspace } from '@/providers/WorkspaceProvider';

/** Keep workspace management separate from the compact switcher in the sidebar. */
export function WorkspaceSwitcher({ onManage }: { onManage?: () => void } = {}) {
  const { activeWorkspaceId, legacyMode, setActiveWorkspaceId, workspaceOptions } = useWorkspace();
  const options = workspaceOptions.map(option => ({
    label: option.shared ? option.label : option.label.replace(/ \([^()]*@[^()]*\)$/, ''),
    value: option.workspaceId,
  }));
  if (!options.length) return null;
  return (
    <View className="relative z-20 gap-2">
      <Text className="text-xs font-medium text-muted-foreground dark:text-zinc-400">Workspace</Text>
      {options.length === 1 ? (
        <View testID="workspace-current" className="min-h-11 flex-row items-center gap-2 rounded-md border border-border bg-card px-3 lg:min-h-9 dark:border-zinc-800 dark:bg-zinc-900">
          <MaterialCommunityIcons name="folder-outline" size={17} color="#717182" />
          <Text className="min-w-0 flex-1 text-sm font-medium text-foreground dark:text-zinc-50" numberOfLines={1}>{options[0].label}</Text>
        </View>
      ) : (
        <DropdownField
          value={activeWorkspaceId || ''}
          options={options}
          onChange={(value) => void setActiveWorkspaceId(value)}
          placeholder="Select workspace"
          accessibilityLabel="Switch workspace"
          triggerClassName="min-h-11 lg:min-h-9 bg-card dark:bg-zinc-900"
        />
      )}
      {!legacyMode ? <Text className="text-xs text-amber-700 dark:text-amber-300">Older records may be under your original workspace.</Text> : null}
      {onManage ? (
        <AppButton label="Manage workspaces" variant="ghost" size="touch" className="self-start px-0" testID="workspace-manage-link" onPress={onManage} />
      ) : null}
    </View>
  );
}
