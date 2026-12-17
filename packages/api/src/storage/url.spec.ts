import { fetchRemoteFile } from './url';

it.each(['127.0.0.1', '[::1]'])('refuses a remote download to literal %s', async (host) => {
  await expect(fetchRemoteFile(`http://${host}:8080/file`)).rejects.toMatchObject({
    cause: expect.objectContaining({ message: 'Remote file URL targets a blocked address' }),
  });
});
