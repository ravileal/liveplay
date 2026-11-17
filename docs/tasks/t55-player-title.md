# T55 — O player mostra "T{n} · EP{nn}" antes do nome do anime (de verdade, na tela)

Branch: `fix/player-title`. Repo: `liveplay`. Consumidor: `/home/ravi/projects/anime-tracker/apps/web`.

Queixa do usuário: *"ao abrir um player de EP, devemos mostrar o número do EP e a season, e só depois o nome do anime"*.

## Medido hoje (o que quebra)

O app monta o título certo — `seriesNavigation.ts:23` gera `T${season} · EP${pad2(number)}` e `:35` compõe `"T4 · EP06 · Tokyo Revengers"`; `TvPlayPage.tsx:207` entrega em `mount.options.title`. Mas a lib **sobrescreve** o nome ao iniciar: `dist/player-ui.js` faz `setName(isLocal ? localName(target.ref) : ctx.name)`, e para arquivo de biblioteca (o caso comum) `isLocal` é verdadeiro — a tela mostra o **nome do arquivo**, não o título do host. Também não existe peso tipográfico nenhum entre episódio e série.

## O que implementar

1. `packages/player-ui/src/index.js` (e o `dist`): quando o host passa `name`/`title` explícito, a lib **não** o substitui pelo nome do arquivo local; o fallback para `localName` só vale quando o host não deu nome. Mesma regra para o título da aba/documento.
2. O rótulo passa a ser composto pelo host com marcação: episódio (`T4 · EP06`) em peso/tamanho maior, nome da série depois, mesma linha, com separador. Nada de string única sem hierarquia.
3. Player aberto por torrent (`mode:"torrent"`) mantém o comportamento atual.
4. `CONTRACT.md`: explicitar que `name` do host é autoridade e que `localName` é só fallback — e subir `VERSION` (minor).

## Owner paths (repo `liveplay`)

`packages/player-ui/src/index.js`, `packages/player-ui/src/extras.js`, `packages/player-ui/src/template.js`, CSS do player, `packages/player-ui/dist/*` (rebuild), `test/player-ui.test.mjs`, `CONTRACT.md`, `VERSION`.
No repo `anime-tracker`: `apps/web/src/tv/TvPlayPage.tsx`, `apps/web/src/tv/seriesNavigation.ts` e `apps/web/src/pages/components/PlayerModal.tsx` apenas para compor/entregar o rótulo com hierarquia.

## Measured acceptance

- `bash scripts/gate.sh` no repo do player → `GATE: PASS` com contagens.
- Teste que falha hoje e passa depois: montar com `name: "T4 · EP06 · Tokyo Revengers"` e ref local → o texto pintado **não** é o nome do arquivo; com `name` vazio → cai no nome do arquivo (fallback preservado).
- Teste do host: o cabeçalho renderiza o episódio com classe própria (peso maior) e a série depois.
