# Palco — documento de projeto

Documento de referência para continuar o desenvolvimento noutras conversas. Resume o que a app é,
as decisões tomadas (e porquê), as convenções e a forma de publicar. **Ler antes de mexer no código.**

*Designed and Developed by Bruno S. Gonçalves with Claude.*

---

## 1. O que é

- **Palco** é uma web app (PWA, funciona offline) para tocar playbacks ao vivo, inspirada no Easy Performer
  (sem copiar código). Pads de áudio organizados em setlists; um pad toca de cada vez.
- Dispositivo principal: **iPad mini (2026)**, também outros iPads, iPhone e Mac (Safari/Chrome).
  Uma só app para todos: o layout adapta-se pela **largura do ecrã** (não há versões por dispositivo).
- Alojamento: **GitHub Pages**, repositório `brunosfgbsg/palco` (público). Endereço: `https://brunosfgbsg.github.io/palco/`.
  O site tem `noindex` (não aparece em pesquisas). As músicas e setlists ficam **só no aparelho** de cada pessoa.
- Uso: o Bruno e alguns colegas. As faixas são **instrumentais com coros** (sem voz principal).

## 2. Convenções de trabalho

- **Língua:** português de Portugal (nunca do Brasil), na app, nos textos e nas conversas.
- **Idioma da app (v1.3.0):** PT/EN escolhido no ⋯ → Definições, guardado em `localStorage` `palco-lang` (omissão `pt`).
  **Todo o texto visível novo** escreve-se nas duas línguas no próprio sítio: `T('texto PT', 'text EN')`.
  Textos fixos do `index.html` (títulos/aria-label) ficam em PT no HTML e são trocados em `applyStaticTexts()`.
  As Instruções têm duas versões em `helpHTML()` (EN primeiro, PT depois) — atualizar as duas.
- **Versões:** `APP_LABEL` visível no formato **X.Y.Z, cada número de 0 a 9** (1.2.9 → 1.3.0; 1.9.9 → 2.0.0).
  v1.0 = primeira versão para uso ao vivo. Internamente há um número de *build* (`APP_VERSION` em app.js =
  `palco-vNN` em sw.js) que sobe sempre +1 — é ele que faz o iPad detetar a atualização.
  `// LABEL: X.Y.Z` no topo de sw.js tem de ser igual a `APP_LABEL`. **Usar `sh tools/bump.sh`.**
- **Cada alteração = nova versão:** subir versão, atualizar `LEIA-ME.md` e o separador **Instruções** do ⋯
  (função `helpHTML()` em app.js) quando muda o comportamento, verificar, publicar.
- **Publicação:** `sh tools/publish.sh "descrição"` → commit + push (o Pages publica em 1–2 min) e cria
  `Palco-web-vX.Y.Z.zip`. O zip também é guardado nas **Transferências do Mac** do Bruno (quando o Mac está ligado)
  e enviado no chat. Commits com o Bruno como autor e a linha `Co-Authored-By: Claude`.
- **Créditos:** no fundo das Definições (⋯): "Palco vX · Designed and Developed by Bruno S. Gonçalves";
  no LEIA-ME: "… with Claude". O nome está na constante `AUTHOR`.
- **Testes:** antes de publicar, testar no Chromium headless (Playwright) com WAVs sintéticos gerados no browser:
  tocar, pausa/retomar, fades, auto-play, cross-fade, seleção, etc. Tirar capturas nos tamanhos
  **iPad mini vertical 744×1133**, **horizontal 1133×744**, iPad 1180×820, iPhone 390×844 e iPhone deitado 844×390.
- **Estilo de decisão do Bruno:** quando ele pede "diz-me o que achas antes de executar", dar opinião e esperar.
  Prefere soluções simples e estáveis para palco; quando uma versão piora, pede para voltar atrás.

## 3. Ficheiros

| Ficheiro | Papel |
|---|---|
| `index.html` | Estrutura: barra de cima (separadores, tamanho dos pads, volume, Editar, ⋯), zona dos pads, barra de baixo (▶ ⏸ ■ ◣ ◣◢, barra de tempo, relógio), diálogos |
| `app.js` | Toda a lógica (≈3500 linhas, comentada em português) |
| `styles.css` | Estilos (as regras mais recentes estão no fim e sobrepõem-se às antigas) |
| `sw.js` | Service worker: cache `palco-vNN`, stale-while-revalidate, `ASSETS` com todos os ficheiros |
| `stretch-worker.js` | Worker que calcula velocidade e tom antes de tocar (Signalsmith; WSOLA como recurso) |
| `signalsmith-stretch.js` | Signalsmith Stretch (WASM, licença MIT) — só o módulo, sem a parte AudioWorklet |
| `pitch-worklet.js` | Antigo processador de tom em tempo real — **já não é usado** |
| `manifest.webmanifest`, `icons/` | PWA |
| `LEIA-ME.md` | Manual do utilizador (histórico por versão) |
| `tools/` | `check-release.sh`, `bump.sh`, `publish.sh` (ver PROJETO.md) |

## 4. Arquitetura técnica

### Armazenamento
- IndexedDB `blobs`: `fileId → { type, data: ArrayBuffer, name }` (a cópia de cada música).
- IndexedDB `kv`: `'library' → { pads, setlists, masterVolume, padSizeIdx, pulseLight, importConfirm, boostDb, version, … }`.
- `sessionStorage`: marcas Played, concerto (`palco-concert`, desde a v1.3.2: fechar a app recomeça). `localStorage`: separador aberto, vista do relógio (`palco-clock`),
  idioma (`palco-lang`).
- Pads partilhados: o mesmo pad pode estar em várias setlists (alterações valem em todas); reimportar a mesma
  música (nome+tamanho) reutiliza o pad/cópia.

### Motor de som (só em memória — decisão firme)
- **Não há leitor `<audio>`**: o Safari engasgava ao ler a música aos poucos. Cada música é **descodificada
  inteira para memória** (`AudioBuffer`) e toca com `AudioBufferSourceNode` dentro do `AudioContext`
  (`latencyHint: 'playback'`, `navigator.audioSession.type = 'playback'` para tocar em modo silencioso).
- Cache em memória: no máximo 3 músicas (a que toca + as 2 seguintes da setlist), pré-preparadas.
  Uma música não preparada demora < 0,5 s (pad **vermelho** "A preparar N%").
- Cadeia por saída (pool de 3): fonte → entrada → **2 filtros highshelf** (modo Público) → ganho do pad → master →
  analyser → destino.
- **Ganho (v1.3.3):** geral (`state.boostDb`, ⋯ → Definições) e por pad (`pad.gainDb`, no editor), ambos 0 a +6 dB de 1 em 1,
  omissão 0; somam-se. Entre o analyser e o destino há dois caminhos (`buildBoost()`/`routeBoost()`): direto (sem ganho
  nenhum, som intacto) ou ganho → limitador (−1 dB) → curva suave que nunca passa de 1.
- **Velocidade e tom são pré-calculados** (Signalsmith Stretch, offline, no worker) e só mudam **com o pad parado**.
  Chave da cache: `fileId|velocidade|meios-tons`. Pads a 100%/0 não são processados.
- Pausa = parar a fonte e guardar a posição; retomar = nova fonte na posição exata com entrada de 80 ms.
- Fim natural: espera a latência de saída ("drain") antes de cortar o volume.
- Ao voltar de segundo plano, o motor é reconstruído no primeiro toque sem música (o iPad deixava-o "mudo").

### Comportamentos principais (ver também Instruções no ⋯)
- **Toque** num pad: toca (o anterior pára). **Toque no pad a tocar: modo Público** — graves mantidos, médios e
  agudos descem (−12 dB por omissão; barra "Público" no editor), transição 0,5 s. **Fade-out só pelo ◣**.
  Toque durante o fade-out **reverte-o**. Duplo toque < 0,7 s = um toque. Toque num pad em pausa retoma.
- **Pads "eco" (âmbar):** a mesma música a tocar noutra setlist; toque leva até ela (com transição de página).
- **Auto-play** por pad, com intervalo; o pad seguinte "respira" (branco, "a seguir") e nos últimos 15 s fica
  laranja com contagem e o **contorno a encher** (sentido dos ponteiros do relógio).
- **Cross-fade** (potência constante sen/cos, sem sincronizar ritmo): botão ◣◢ na barra (para o próximo da
  setlist) e opção por pad (entra por cima; com auto-play entra antes do fim real, ignorando o silêncio final).
- **Relógio** (barra de baixo, grande): toque alterna **Hora atual** / **Duração concerto** (mesmo formato
  HH:MM:SS). O concerto começa ao fim de 8 min de música tocada (v1.3.2), somando músicas terminadas ou não
  (pausas não somam; `concertTick()`), contando desde o início da primeira música da soma; termina após 1 h sem
  música, que também põe a soma a zero; recomeçar no ⋯ ou ao fechar a app
  (a PWA não distingue o fecho pelo utilizador do fecho pelo iPadOS).
- **Setlists:** separadores com nº de músicas e duração total; deslizar o dedo na zona dos pads muda de setlist
  (a página segue o dedo); reordenar no modo Editar.
- **Modo Editar:** toque abre o editor do pad; manter e arrastar reordena; **círculo** seleciona vários (laranja);
  com seleção, tocar num selecionado ou em **Opções…** abre o **mesmo editor aplicado a todos** ("vários" onde
  os valores diferem), com mover/copiar/retirar.
- **Importação:** pad +; com "Confirmar antes de importar" (⋯, ligado por omissão) aparece a lista com nomes
  completos, todos marcados; nada é guardado antes de "Importar".
- **⋯ Definições:** separadores Definições/Instruções (abre sempre em Definições); opções (idioma, ganho extra, luz ao ritmo da música,
  confirmar importação), ações (verificar atualizações, cor padrão, limpar Played, recomeçar concerto),
  informação. Só fecha em "Fechar" ou tocando fora.
- **Atualizações:** botão verde "⟳ Atualizar para vX" quando há versão nova; só atualiza com nada a tocar.

### Layout
- **Tamanho dos pads (v1.3.3):** 7 níveis, 2^(n/3) com n de −3 a 3 (`PAD_SIZES`); botões com desenhos de pads, separados do
  volume. `state.version` 4: o índice antigo (8 níveis) é convertido uma vez em `loadLibrary()`. Abaixo do padrão, as
  etiquetas do pad ficam numa só linha (`.pads-xs`).
- Faixas por largura: ≤ 600 px (iPhone vertical, compacto); 601–1000 px **e altura ≤ 500 px** (telemóvel deitado);
  o resto (todos os iPads, incluindo o mini nas duas orientações, e o Mac) = layout completo com relógio de 66 px.
- A barra de baixo **nunca cresce** em altura; nomes dos pads encolhem (até 65%, mín. 12 px) para caberem inteiros.
- Diálogos ajustam-se ao ecrã visível (`dvh` + safe-area), cabeçalho fixo; avisos (toast) são *popover* por cima.

## 5. Tentado e rejeitado (não repetir)
- Leitor `<audio>` / pré-carregar só por URL — engasgos no iPad. Substituído pelo motor em memória.
- Tom em tempo real (worklet granular) e "motor próprio" de velocidade — som tipo "chorus".
- Velocidade em tempo real — risco de falhas; preferido pré-calcular.
- Ajustes da barra do iPhone com `svh/lvh`/JS na rotação (v0.42–0.43) — pioraram; voltou-se à v0.41.
- Tolerância extra de movimento/pointercancel nos toques (v0.48) — desnecessária.
- Separar apps por dispositivo; manter o leitor antigo como alternativa; reduzir a cache para 2 músicas;
  "retomar após recarga"; avisos "pad já existe noutra setlist".
- O deslize entre setlists não funciona em iPads antigos (aceite).

## 6. Ideias em aberto (não pedidas ainda)
- Contador de utilizadores (GoatCounter, anónimo; separar "app instalada" de "site").
- Pedal Bluetooth (AirTurn/PageFlip), bloqueio de palco, cópia de segurança/partilha de setlists,
  notas no pad, normalização de volume, fim personalizado/loop de secção, tema de alto contraste.
- Rótulo da barra "Público" → "Público: intensidade" com extremos "suave/forte" (proposto, por confirmar).
