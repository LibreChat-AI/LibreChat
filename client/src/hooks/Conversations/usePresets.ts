import { useCallback, useEffect, useRef, useState } from 'react';
import filenamify from 'filenamify';
import { useAtomValue, useSetAtom } from 'jotai';
import { useToastContext } from '@librechat/client';
import { presetFamily } from '@librechat/chat/react';
import { useQueryClient } from '@tanstack/react-query';
import { useRecoilState, useSetRecoilState, useRecoilValue } from 'recoil';
import { useCreatePresetMutation } from 'librechat-data-provider/react-query';
import { QueryKeys, getDefaultParamsEndpoint } from 'librechat-data-provider';
import type { TPreset, TEndpointsConfig } from 'librechat-data-provider';
import {
  normalizeExportFilename,
  removeUnavailableTools,
  getConvoSwitchLogic,
  resolvePresetSpec,
  buildPresetUpdate,
  cleanupPreset,
} from '~/utils';
import {
  useUpdatePresetMutation,
  useDeletePresetMutation,
  useGetStartupConfig,
  useGetPresetsQuery,
} from '~/data-provider';
import useGetConversation from '~/hooks/Conversations/useGetConversation';
import { runPlaygroundAction } from '~/components/Chat/Playground/state';
import useDefaultConvo from '~/hooks/Conversations/useDefaultConvo';
import { importWithRecovery } from '~/lib/assets/lazy';
import { useAuthContext } from '~/hooks/AuthContext';
import useModelSpecs from '~/hooks/Agents/specs';
import { NotificationSeverity } from '~/common';
import useNewConvo from '~/hooks/useNewConvo';
import { useLocalize } from '~/hooks';
import store from '~/store';

export default function usePresets(index = 0) {
  const localize = useLocalize();
  const hasLoaded = useRef(false);
  const inFlightFieldsRef = useRef<Map<string, Set<string>>>(new Map());
  const inFlightCountsRef = useRef<Map<string, number>>(new Map());
  const queryClient = useQueryClient();
  const { showToast } = useToastContext();
  const getConversation = useGetConversation(index);
  const { user, isAuthenticated } = useAuthContext();
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [presetToDelete, setPresetToDelete] = useState<TPreset | null>(null);

  const modularChat = useRecoilValue(store.modularChat);
  const availableTools = useRecoilValue(store.availableTools);
  const setPresetModalVisible = useSetRecoilState(store.presetModalVisible);
  const [_defaultPreset, setDefaultPreset] = useRecoilState(store.defaultPreset);
  const run = useSetAtom(runPlaygroundAction);
  const presetsQuery = useGetPresetsQuery({ enabled: !!user && isAuthenticated });
  const preset = useAtomValue(presetFamily(index));
  const setPreset = useSetAtom(presetFamily(index));
  const { data: startupConfig } = useGetStartupConfig();
  const modelSpecs = useModelSpecs(startupConfig);
  const { newConversation } = useNewConvo(index);

  useEffect(() => {
    const { data: presets } = presetsQuery;
    /** The default spec's preset (no `presetId`, set by `useAppStartup`) must not hide a pin */
    if (_defaultPreset?.presetId || !presets || hasLoaded.current) {
      return;
    }

    if (presets && presets.length > 0 && user && presets[0].user !== user.id) {
      presetsQuery.refetch();
      return;
    }

    const defaultPreset = presets.find((p) => p.defaultPreset);
    if (!defaultPreset) {
      hasLoaded.current = true;
      return;
    }
    /** `ChatRoute` starts the first new chat from the pin, after waiting for this query */
    setDefaultPreset(defaultPreset);
    hasLoaded.current = true;
    // dependencies are stable and only needed once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetsQuery.data, user]);

  const setPresets = useCallback(
    (presets: TPreset[]) => {
      queryClient.setQueryData<TPreset[]>([QueryKeys.presets], presets);
    },
    [queryClient],
  );

  const deletePresetsMutation = useDeletePresetMutation({
    onMutate: (preset) => {
      if (!preset) {
        setPresets([]);
        return;
      }
      const previousPresets = presetsQuery.data ?? [];
      if (previousPresets) {
        setPresets(previousPresets.filter((p) => p.presetId !== preset.presetId));
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries([QueryKeys.presets]);
      showToast({
        message: localize('com_endpoint_preset_delete_success'),
        severity: NotificationSeverity.SUCCESS,
        showIcon: true,
      });
    },
    onError: (error) => {
      queryClient.invalidateQueries([QueryKeys.presets]);
      console.error('Error deleting the preset:', error);
      showToast({
        message: localize('com_endpoint_preset_delete_error'),
        severity: NotificationSeverity.ERROR,
        showIcon: true,
      });
    },
  });
  const createPresetMutation = useCreatePresetMutation();
  const updatePreset = useUpdatePresetMutation({
    onMutate: async () => {
      await queryClient.cancelQueries([QueryKeys.presets]);
    },
    onSuccess: (data, preset) => {
      const toastTitle = data.title ? `"${data.title}"` : localize('com_endpoint_preset_title');
      let message = `${toastTitle} ${localize('com_ui_saved')}`;
      if (data.defaultPreset && data.presetId !== _defaultPreset?.presetId) {
        message = `${toastTitle} ${localize('com_endpoint_preset_default')}`;
        setDefaultPreset(data);
        newConversation({
          preset: { ...data, spec: resolvePresetSpec(data, modelSpecs) },
          disableParams: true,
          retarget: true,
        });
      } else if (preset.defaultPreset === false) {
        setDefaultPreset(null);
        message = `${toastTitle} ${localize('com_endpoint_preset_default_removed')}`;
      } else if (data.defaultPreset && data.presetId === _defaultPreset?.presetId) {
        setDefaultPreset(data);
      }
      queryClient.setQueryData<TPreset[]>([QueryKeys.presets], (prev) =>
        prev?.map((p) => (p.presetId === data.presetId ? data : p)),
      );
      showToast({
        message,
      });
    },
    onError: (error) => {
      console.error('Error updating the preset:', error);
      showToast({
        message: localize('com_endpoint_preset_save_error'),
        severity: NotificationSeverity.ERROR,
      });
    },
    onSettled: () => {
      queryClient.invalidateQueries([QueryKeys.presets]);
    },
  });

  const getDefaultConversation = useDefaultConvo();

  const importPreset = (jsonPreset: TPreset) => {
    createPresetMutation.mutate(
      { ...jsonPreset },
      {
        onSuccess: () => {
          showToast({
            message: localize('com_endpoint_preset_import'),
          });
          queryClient.invalidateQueries([QueryKeys.presets]);
        },
        onError: (error) => {
          console.error('Error uploading the preset:', error);
          showToast({
            message: localize('com_endpoint_preset_import_error'),
            severity: NotificationSeverity.ERROR,
          });
        },
      },
    );
  };

  const onFileSelected = (jsonData: Record<string, unknown>) => {
    const endpointsConfig = queryClient.getQueryData<TEndpointsConfig>([QueryKeys.endpoints]);
    const endpoint = typeof jsonData.endpoint === 'string' ? jsonData.endpoint : undefined;
    const jsonPreset = {
      ...cleanupPreset({
        preset: jsonData,
        defaultParamsEndpoint: getDefaultParamsEndpoint(endpointsConfig, endpoint),
      }),
      presetId: null,
    };
    importPreset(jsonPreset);
  };

  const onSelectPreset = (_newPreset: TPreset) => {
    if (!_newPreset) {
      return;
    }

    const conversation = getConversation();
    const newPreset = removeUnavailableTools(_newPreset, availableTools);

    const toastTitle = newPreset.title
      ? `"${newPreset.title}"`
      : localize('com_endpoint_preset_title');

    showToast({
      message: `${toastTitle} ${localize('com_endpoint_preset_selected_title')}`,
      showIcon: false,
      duration: 750,
    });

    const endpointsConfig = queryClient.getQueryData<TEndpointsConfig>([QueryKeys.endpoints]);

    const {
      shouldSwitch,
      isNewModular,
      newEndpointType,
      isCurrentModular,
      isExistingConversation,
    } = getConvoSwitchLogic({
      newEndpoint: newPreset.endpoint ?? '',
      modularChat,
      conversation,
      endpointsConfig,
    });

    newPreset.spec = resolvePresetSpec(newPreset, modelSpecs);
    newPreset.iconURL = newPreset.iconURL ?? null;
    newPreset.modelLabel = newPreset.modelLabel ?? null;
    newPreset.greeting = newPreset.greeting ?? undefined;
    const isModular = isCurrentModular && isNewModular && shouldSwitch;
    const disableParams = newPreset.defaultPreset === true;
    if (isExistingConversation && isModular) {
      const currentConvo = getDefaultConversation({
        /* target endpointType is necessary to avoid endpoint mixing */
        conversation: {
          ...(conversation ?? {}),
          spec: null,
          iconURL: null,
          modelLabel: null,
          greeting: newPreset.greeting ?? undefined,
          endpointType: newEndpointType,
        },
        preset: { ...newPreset, endpointType: newEndpointType },
        cleanInput: true,
      });

      /* We don't reset the latest message, only when changing settings mid-converstion */
      newConversation({
        template: currentConvo,
        preset: currentConvo,
        keepAddedConvos: true,
        disableParams,
      });
      return;
    }

    newConversation({
      preset: newPreset,
      keepAddedConvos: isModular,
      disableParams,
      retarget: true,
    });
  };

  const onChangePreset = (preset: TPreset) => {
    setPreset(preset);
    setPresetModalVisible(true);
  };

  const clearAllPresets = () => deletePresetsMutation.mutate(undefined);

  const onDeletePreset = (preset: TPreset) => {
    setPresetToDelete(preset);
    setShowDeleteDialog(true);
  };

  const confirmDeletePreset = () => {
    if (!presetToDelete) {
      return;
    }
    deletePresetsMutation.mutate(presetToDelete);
    setShowDeleteDialog(false);
    setPresetToDelete(null);
  };

  const submitPreset = () => {
    if (!preset) {
      return;
    }

    const endpointsConfig = queryClient.getQueryData<TEndpointsConfig>([QueryKeys.endpoints]);
    const defaultParamsEndpoint = getDefaultParamsEndpoint(endpointsConfig, preset.endpoint);
    const storedPresets =
      queryClient.getQueryData<TPreset[]>([QueryKeys.presets]) ?? presetsQuery.data;
    const presetId = preset.presetId ?? undefined;
    const previous = presetId ? storedPresets?.find((p) => p.presetId === presetId) : undefined;
    const previousKeys = presetId ? inFlightFieldsRef.current.get(presetId) : undefined;
    const payload = buildPresetUpdate({
      preset,
      previous,
      previousKeys,
      defaultParamsEndpoint,
    });

    const submit = () => {
      if (presetId) {
        const tracked = new Set(inFlightFieldsRef.current.get(presetId));
        for (const [key, value] of Object.entries(payload)) {
          if (value !== undefined && value !== null) {
            tracked.add(key);
          }
        }
        inFlightFieldsRef.current.set(presetId, tracked);
        inFlightCountsRef.current.set(presetId, (inFlightCountsRef.current.get(presetId) ?? 0) + 1);
      }
      updatePreset.mutate(payload, {
        onSettled: () => {
          if (!presetId) {
            return;
          }
          const remaining = (inFlightCountsRef.current.get(presetId) ?? 0) - 1;
          if (remaining <= 0) {
            inFlightCountsRef.current.delete(presetId);
            inFlightFieldsRef.current.delete(presetId);
          } else {
            inFlightCountsRef.current.set(presetId, remaining);
          }
        },
      });
    };
    if (preset.defaultPreset && preset.presetId !== _defaultPreset?.presetId) run(submit);
    else submit();
  };

  const onSetDefaultPreset = (preset: TPreset, remove = false) => {
    const submit = () => updatePreset.mutate({ ...preset, defaultPreset: !remove });
    if (remove || preset.presetId === _defaultPreset?.presetId) submit();
    else run(submit);
  };

  const exportPreset = async () => {
    if (!preset) {
      return;
    }
    const fileName = normalizeExportFilename(filenamify(preset.title || 'preset'));
    const exportFromJSON = await importWithRecovery(() => import('export-from-json'))
      .then((m) => m.default)
      .catch((error: unknown) => {
        console.error('Error loading the preset exporter:', error);
        showToast({
          message: localize('com_endpoint_preset_export_error'),
          severity: NotificationSeverity.ERROR,
        });
        return null;
      });
    if (!exportFromJSON) {
      return;
    }
    const endpointsConfig = queryClient.getQueryData<TEndpointsConfig>([QueryKeys.endpoints]);
    exportFromJSON({
      data: cleanupPreset({
        preset,
        defaultParamsEndpoint: getDefaultParamsEndpoint(endpointsConfig, preset.endpoint),
      }),
      fileName,
      exportType: exportFromJSON.types.json,
    });
  };

  return {
    presetsQuery,
    onSetDefaultPreset,
    onFileSelected,
    onSelectPreset,
    onChangePreset,
    clearAllPresets,
    onDeletePreset,
    submitPreset,
    exportPreset,
    showDeleteDialog,
    setShowDeleteDialog,
    presetToDelete,
    confirmDeletePreset,
  };
}
