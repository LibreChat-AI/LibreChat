import { atom } from 'recoil';
import { atom as jotaiAtom } from 'jotai';
import { atomWithLocalStorage } from '~/store/utils';

/** The prompts list's `category` filter, owned by the prompts feature. */
export const promptsCategoryAtom = jotaiAtom('');

// Static atoms without localStorage
const staticAtoms = {
  // `name` filter
  promptsName: atom<string>({ key: 'promptsName', default: '' }),
  // `pageNumber` filter
  promptsPageNumber: atom<number>({ key: 'promptsPageNumber', default: 1 }),
  // `pageSize` filter
  promptsPageSize: atom<number>({ key: 'promptsPageSize', default: 10 }),
};

// Atoms with localStorage
const localStorageAtoms = {
  autoSendPrompts: atomWithLocalStorage('autoSendPrompts', true),
  alwaysMakeProd: atomWithLocalStorage('alwaysMakeProd', true),
};

export default { ...staticAtoms, ...localStorageAtoms };
