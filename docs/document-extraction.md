# Reading uploaded documents and pictures

LibreChat reads the text of uploaded documents, renders their previews, and makes pictures ready to
store and to send to a model. The default Docker Compose files and the Helm chart start a small
service for that, `extraction`. It opens every file in a process of its own that ends with the file,
and holds none of LibreChat's keys. OCR, speech and the RAG API work as before.

- **Documents:** Word, Excel, PowerPoint, OpenDocument and PDF files.
- **Pictures:** uploads in a chat, profile and agent pictures, pictures that tools, MCP servers and code
  produce, and edits of an area of a picture.

An installation without the service, for example one started with `npm run backend`, opens documents
and pictures inside LibreChat. The results are the same either way.

What LibreChat itself still does with a picture where the service runs: it reads the first bytes to tell
the type, draws its own label for generated pictures and the marks for an edited area, and signs
generated pictures if `imageGeneration.contentCredentials` is on.

## Settings

| Setting                          | Default                                                  | Meaning                                                               |
| -------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------- |
| `EXTRACTION_URL`                 | `http://extraction:8000`                                 | Leave empty and remove `fileConfig.extractionService` to read locally |
| `EXTRACTION_TOKEN_FILE`          | `/run/extraction/token`                                  | File with the token that LibreChat sends                              |
| `EXTRACTION_IMAGE`               | `ghcr.io/librechat-ai/code-interpreter-extraction:1.387` | Image, for example from your own registry                             |
| `EXTRACTION_CONCURRENCY`         | `2`                                                      | Documents read at the same time. Further ones wait up to 30 s         |
| `EXTRACTION_PICTURE_CONCURRENCY` | as above                                                 | Pictures processed at the same time, beside the documents             |
| `EXTRACTION_PICTURE_MB`          | `128`                                                    | Largest picture. Raise `size` of `/jobs` in the Compose file with it  |
| `EXTRACTION_DEADLINE_MS`         | `60000`                                                  | Time for one file                                                     |

They are variables in `.env`. The first two can also be set in `librechat.yaml`, which wins:

```yaml
fileConfig:
  extractionService:
    url: http://extraction:8000
    tokenFile: /run/extraction/token
    # How long LibreChat waits for one file, including the wait for its turn.
    deadlineMs: 95000
    # false: process pictures inside LibreChat, and only documents in the service.
    pictures: true
    # How long a picture waits for a service that is starting again. 0: not at all.
    pictureWaitMs: 15000
    # The longest wait for a picture that holds up something else, for example a sign-in.
    pictureQuickMs: 10000
```

The Compose files create the token on the first start. LibreChat gets the token, and the service only
its SHA-256. The service has a network of its own with no way out and publishes no port. The two share
nothing else. The container gets at most 2 GB of memory. The files being worked on lie in its memory
too, at most 512 MB of them.

## Updating an existing installation

Take the new Compose file and start it as usual. An existing `.env` needs no change.

```sh
docker compose pull
docker compose up -d
```

The Compose files and the chart name the version of the service that belongs to them, so a newer one
comes with newer files. To take another one, set `EXTRACTION_IMAGE`, or `extraction.image.tag` in the
chart.

- **A Compose file of your own, or an older one:** nothing changes. LibreChat reads documents itself
  unless you set `EXTRACTION_URL` or add `fileConfig.extractionService` to `librechat.yaml`.
- **A service from before 1.387:** it reads documents and does not know pictures. LibreChat processes
  those itself then, and its log names the version that is needed. Take the new number for the image,
  and `size=512m` for `/jobs`.
- **Helm:** after the upgrade every LibreChat pod has a second container, `extraction`, that requests
  256 Mi of memory and may use 3 Gi, and with `agentHost.enabled` so does the agent host's pod. Count
  it in node sizes and quotas. `extraction.enabled: false` turns it off.
- **The new image cannot be pulled:** `docker compose up` stops before it starts anything. Copy the
  image to a registry you can reach and set `EXTRACTION_IMAGE`, or go without the service: set
  `EXTRACTION_URL=` in `.env`. Remove the entire `fileConfig.extractionService` block from
  `librechat.yaml`, even if it has no `url`. Add this to `docker-compose.override.yml`.

  ```yaml
  services:
    extraction: { profiles: ['off'] }
    extraction-init: { profiles: ['off'] }
  ```

  Compose does not load that file on its own when you name others, as with `deploy-compose.yml`. Add
  `-f docker-compose.override.yml` to the command then.

- **`api` runs with `network_mode: host`:** Compose refuses that together with the networks of the new
  file. The section "HOST NETWORK" of `docker-compose.override.yml.example` shows the way.

## When the service is away

With Compose, LibreChat starts and runs without it and logs a warning. It does not fall back to opening
files itself.

- **Pictures** wait up to 15 seconds (`pictureWaitMs`) for a service that is starting again. After that
  an upload, a profile picture or an agent picture is refused with the request to try again. A picture
  that a tool has just made is kept as the tool delivered it, and signed if that is on, unless it needs
  the label for generated pictures. Signing in makes one attempt and waits at most 10 seconds
  (`pictureQuickMs`); the picture is left out if that fails.
- **Documents:** a file whose text cannot be read is attached without text and the person is told so; an
  upload that needs the text, such as "Upload as Text", is refused with the request to try again.

```sh
docker compose logs extraction extraction-init
```

- `The document service did not answer`: the container is not running, or `api` is not in the network
  `extraction`.
- `status 401`: the two volumes do not belong together. Remove the containers and the volumes
  `extraction-token` and `extraction-verifier`; the next start creates new ones.

## Kubernetes

See "Reading uploaded documents" in the [chart's readme](../helm/librechat/readme.md).
