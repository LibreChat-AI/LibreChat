import React, { useState, useEffect } from 'react';
import { Loader2, FileSpreadsheet, ChevronRight, CheckCircle } from 'lucide-react';
import {
  OGDialog,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
  OGDialogFooter,
  Button,
} from '@librechat/client';
import { useSheetsSpreadsheets, useSheetsMetadata } from '~/data-provider/Integrations/queries';
import { useSheetsSelection } from '~/data-provider/Integrations/mutations';
import { useLocalize } from '~/hooks';

interface Spreadsheet {
  id: string;
  name: string;
  createdTime?: string;
  modifiedTime?: string;
  webViewLink?: string;
}

interface Worksheet {
  title: string;
  sheetId: number;
  index: number;
  rowCount?: number;
  columnCount?: number;
}

interface SpreadsheetSelectorProps {
  integrationId: string;
  onComplete: (selection: {
    spreadsheetId: string;
    spreadsheetName: string;
    worksheetName: string;
  }) => void;
  onCancel: () => void;
}

const SpreadsheetSelector: React.FC<SpreadsheetSelectorProps> = ({
  integrationId,
  onComplete,
  onCancel,
}) => {
  const localize = useLocalize();
  const [loading, setLoading] = useState(true);
  const [spreadsheets, setSpreadsheets] = useState<Spreadsheet[]>([]);
  const [selectedSpreadsheet, setSelectedSpreadsheet] = useState<Spreadsheet | null>(null);
  const [worksheets, setWorksheets] = useState<Worksheet[]>([]);
  const [selectedWorksheet, setSelectedWorksheet] = useState<Worksheet | null>(null);
  const [loadingWorksheets, setLoadingWorksheets] = useState(false);
  const [, setError] = useState<string | null>(null);
  const [step, setStep] = useState<'setup' | 'configure' | 'test'>('setup');
  const [verifying, setVerifying] = useState(false);

  // Load spreadsheets via React Query
  const spreadsheetsQuery = useSheetsSpreadsheets(integrationId, { enabled: !!integrationId });
  useEffect(() => {
    setLoading(true);
    const items = spreadsheetsQuery.data?.spreadsheets || [];
    setSpreadsheets(items);
    if (items.length >= 0) {
      setStep('configure');
    }
    setLoading(false);
  }, [integrationId, spreadsheetsQuery.data]);

  // Select spreadsheet; worksheets load via metadata hook
  const handleSpreadsheetSelect = async (value: string) => {
    const spreadsheet = spreadsheets.find((s) => s.id === value);
    if (!spreadsheet) return;
    setSelectedSpreadsheet(spreadsheet);
    setSelectedWorksheet(null);
    setLoadingWorksheets(true);
    setError(null);
  };

  const metadataQuery = useSheetsMetadata(integrationId, selectedSpreadsheet?.id || '', {
    enabled: !!selectedSpreadsheet,
  });
  useEffect(() => {
    if (!selectedSpreadsheet) return;
    if (metadataQuery.data?.sheets) {
      setWorksheets(metadataQuery.data.sheets);
    }
    setLoadingWorksheets(!!metadataQuery.isFetching);
  }, [selectedSpreadsheet, metadataQuery.data, metadataQuery.isFetching]);

  const handleWorksheetSelect = (value: string) => {
    const worksheet = worksheets.find((w) => String(w.sheetId) === value);
    if (worksheet) {
      setSelectedWorksheet(worksheet);
    }
  };

  const selectionMutation = useSheetsSelection();
  const handleContinue = async () => {
    if (step === 'test') {
      // Final completion
      if (selectedSpreadsheet && selectedWorksheet) {
        onComplete({
          spreadsheetId: selectedSpreadsheet.id,
          spreadsheetName: selectedSpreadsheet.name,
          worksheetName: selectedWorksheet.title,
        });
      }
      return;
    }

    if (selectedSpreadsheet && selectedWorksheet) {
      setVerifying(true);
      setError(null);
      try {
        await selectionMutation.mutateAsync({
          integrationId,
          payload: {
            spreadsheetId: selectedSpreadsheet.id,
            spreadsheetName: selectedSpreadsheet.name,
            worksheetName: selectedWorksheet.title,
          },
        });
        setStep('test');
      } catch (err: any) {
        setError(err.response?.data?.message || 'Failed to save selection');
      } finally {
        setVerifying(false);
      }
    }
  };

  // Custom dropdown/modal logic
  const [showSheetModal, setShowSheetModal] = useState(false);
  const [showWorksheetModal, setShowWorksheetModal] = useState(false);

  if (loading) {
    return (
      <OGDialog open={true} onOpenChange={() => {}}>
        <OGDialogContent className="max-w-2xl">
          <div className="flex items-center justify-center py-12">
            <Loader2 className="h-10 w-10 animate-spin text-blue-500" />
            <span className="ml-4 text-lg">{localize('com_ui_integration_sheets_loading')}</span>
          </div>
        </OGDialogContent>
      </OGDialog>
    );
  }

  return (
    <OGDialog open={true} onOpenChange={(open) => !open && onCancel()}>
      <OGDialogContent className="max-w-2xl overflow-visible focus:outline-none">
        <OGDialogHeader>
          <OGDialogTitle className="flex items-center gap-2">
            <FileSpreadsheet className="h-5 w-5 text-green-600" />
            {localize('com_ui_integration_sheets_connect_title')}
          </OGDialogTitle>
        </OGDialogHeader>

        <div className="py-2">
          {/* Step Tabs ...existing code... */}

          {/* Error Banner ...existing code... */}

          <div className="space-y-6">
            {step === 'configure' && (
              <>
                {/* Custom Spreadsheet Selection Dropdown */}
                <div className="relative">
                  <label className="text-text-primary mb-1.5 block text-sm font-medium">
                    {localize('com_ui_integration_sheets_spreadsheet')}{' '}
                    <span className="text-red-500">*</span>
                  </label>
                  <button
                    className="w-full cursor-pointer rounded-lg border border-gray-300 bg-white px-4 py-2 text-left shadow-sm transition focus:ring-2 focus:ring-blue-500 dark:border-gray-700 dark:bg-gray-900"
                    onClick={() => {
                      setShowWorksheetModal(false);
                      setShowSheetModal(!showSheetModal);
                    }}
                  >
                    <span className="flex items-center justify-between">
                      {selectedSpreadsheet?.name ||
                        localize('com_ui_integration_sheets_select_spreadsheet')}
                      <ChevronRight className="ml-2 h-4 w-4 text-gray-400" />
                    </span>
                  </button>
                  {showSheetModal && (
                    <>
                      <div
                        className="fixed inset-0 z-[9998]"
                        onClick={() => setShowSheetModal(false)}
                      />
                      <div className="absolute top-full right-0 left-0 z-[9999] mt-2 max-h-64 overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-2xl dark:border-gray-800 dark:bg-gray-900">
                        <ul className="py-1">
                          {spreadsheets.map((s) => (
                            <li key={s.id}>
                              <button
                                className="w-full px-4 py-2 text-left transition hover:bg-blue-100 focus:bg-blue-200 dark:hover:bg-blue-900 dark:focus:bg-blue-800"
                                onClick={() => {
                                  handleSpreadsheetSelect(s.id);
                                  setShowSheetModal(false);
                                }}
                              >
                                {s.name}
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </>
                  )}
                  {spreadsheets.length === 0 && (
                    <p className="text-text-secondary mt-1 text-xs">
                      {localize('com_ui_integration_sheets_none_found')}
                    </p>
                  )}
                </div>

                {/* Custom Worksheet Selection Dropdown */}
                <div className="relative">
                  <label className="text-text-primary mb-1.5 block text-sm font-medium">
                    {localize('com_ui_integration_sheets_worksheet')}{' '}
                    <span className="text-red-500">*</span>
                  </label>
                  {!selectedSpreadsheet && (
                    <div className="border-border-light rounded-md border border-dashed bg-black/[0.02] p-8 text-center dark:bg-white/[0.02]">
                      <p className="text-text-secondary text-sm">
                        {localize('com_ui_integration_sheets_select_first')}
                      </p>
                    </div>
                  )}
                  {selectedSpreadsheet && loadingWorksheets && (
                    <div className="border-border-light flex justify-center rounded-md border border-dashed p-8">
                      <Loader2 className="text-text-secondary h-5 w-5 animate-spin" />
                    </div>
                  )}
                  {selectedSpreadsheet && !loadingWorksheets && (
                    <>
                      <button
                        className="w-full cursor-pointer rounded-lg border border-gray-300 bg-white px-4 py-2 text-left shadow-sm transition focus:ring-2 focus:ring-blue-500 dark:border-gray-700 dark:bg-gray-900"
                        onClick={() => {
                          setShowSheetModal(false);
                          setShowWorksheetModal(!showWorksheetModal);
                        }}
                      >
                        <span className="flex items-center justify-between">
                          {selectedWorksheet?.title ||
                            localize('com_ui_integration_sheets_select_worksheet')}
                          <ChevronRight className="ml-2 h-4 w-4 text-gray-400" />
                        </span>
                      </button>
                      {showWorksheetModal && (
                        <>
                          <div
                            className="fixed inset-0 z-[9999]"
                            onClick={() => setShowWorksheetModal(false)}
                          />
                          <div className="absolute top-full right-0 left-0 z-[10000] mt-2 max-h-64 overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-2xl dark:border-gray-800 dark:bg-gray-900">
                            <ul className="py-1">
                              {worksheets.map((w) => (
                                <li key={w.sheetId}>
                                  <button
                                    className="w-full px-4 py-2 text-left transition hover:bg-blue-100 focus:bg-blue-200 dark:hover:bg-blue-900 dark:focus:bg-blue-800"
                                    onClick={() => {
                                      handleWorksheetSelect(String(w.sheetId));
                                      setShowWorksheetModal(false);
                                    }}
                                  >
                                    {w.title}
                                  </button>
                                </li>
                              ))}
                            </ul>
                          </div>
                        </>
                      )}
                    </>
                  )}
                </div>
              </>
            )}

            {step === 'test' && (
              <div className="flex flex-col items-center justify-center py-8 text-center">
                <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-green-100 dark:bg-green-900/30">
                  <CheckCircle className="h-8 w-8 text-green-600 dark:text-green-400" />
                </div>
                <h3 className="text-text-primary mb-2 text-xl font-semibold">
                  {localize('com_ui_integration_connected_title', { 0: 'Google Sheets' })}
                </h3>
                <p className="text-text-secondary mb-1">
                  {localize('com_ui_integration_sheets_spreadsheet_prefix')}{' '}
                  <span className="text-text-primary font-medium">{selectedSpreadsheet?.name}</span>
                </p>
                <p className="text-text-secondary">
                  {localize('com_ui_integration_sheets_worksheet_prefix')}{' '}
                  <span className="text-text-primary font-medium">{selectedWorksheet?.title}</span>
                </p>
              </div>
            )}
          </div>
        </div>

        <OGDialogFooter>
          {step === 'test' ? (
            <Button variant="submit" onClick={handleContinue}>
              {localize('com_ui_integration_finish')}
            </Button>
          ) : (
            <>
              <Button variant="outline" onClick={onCancel}>
                {localize('com_ui_cancel')}
              </Button>
              <Button
                variant="submit"
                onClick={handleContinue}
                disabled={!selectedSpreadsheet || !selectedWorksheet || verifying}
              >
                {verifying ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    {localize('com_ui_saving')}
                  </>
                ) : (
                  localize('com_ui_continue')
                )}
              </Button>
            </>
          )}
        </OGDialogFooter>
      </OGDialogContent>
    </OGDialog>
  );
};

export default SpreadsheetSelector;
