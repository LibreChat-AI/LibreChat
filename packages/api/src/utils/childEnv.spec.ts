import { childEnv } from './childEnv';

it('matches Windows system names once and leaves worker profile defaults to the OS', () => {
  const source = {
    Path: 'tools',
    PathExt: '.EXE;.CMD',
    SystemRoot: 'C:\\Windows',
    TeMp: 'scratch',
    TEMP: 'preferred',
    tMp: 'other',
    Home: 'private',
    Tz: 'Asia/Tokyo',
    UserProfile: 'private',
    nOdE_OpTiOnS: '--inspect',
    https_proxy: 'https://user:password@example.org',
    OpenAI_API_Key: 'secret',
    Mongo_URI: 'private',
  };
  const system = { SYSTEMROOT: source.SystemRoot, TEMP: source.TEMP, TMP: source.tMp };
  expect(childEnv('worker', source, 'win32')).toEqual(system);
  expect(childEnv('command', source, 'win32')).toEqual({
    ...system,
    PATH: source.Path,
    PATHEXT: source.PathExt,
    HOME: source.Home,
    TZ: source.Tz,
  });
});
