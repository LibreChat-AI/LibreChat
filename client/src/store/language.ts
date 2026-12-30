import { atom } from 'recoil';
import Cookies from 'js-cookie';
import { readStoredLanguage as readStoredLang } from '~/locales/storage';
import { atomWithLocalStorage } from './utils';

const defaultLang = () => {
  const userLang =
    (typeof navigator !== 'undefined' ? navigator.language || navigator.languages?.[0] : null) ??
    'en';
  return Cookies.get('lang') || readStoredLang() || userLang;
};

const lang = atomWithLocalStorage('lang', defaultLang());
const languageLoading = atom<boolean>({
  key: 'languageLoading',
  default: false,
});

export default { lang, languageLoading };
