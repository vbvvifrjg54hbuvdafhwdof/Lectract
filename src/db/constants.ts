export const DB_NAME = 'lextract_offline_db';
export const DB_VERSION = 1;

export const REQUIRED_OBJECT_STORES = [
  'folders',
  'documents',
  'readingPositions',
  'displayOverrides',
  'registeredEntries',
  'externalDicts',
  'externalDictEntries',
  'importedFonts',
  'appPrefs',
  'dictCache',
] as const;

export const VOCAB_SYNC_CHANNEL = 'lextract_vocab_sync';
export const DICT_SYNC_CHANNEL = 'lextract_dict_sync';
