# Palco — pads de áudio em setlists, para Mac e iPad (web app)

*Designed and Developed by Bruno S. Gonçalves with Claude.*

Cada setlist é uma grelha de pads que tocam músicas, com fade-in/out, loop, ponto de início,
velocidade e tom e auto-play. Funciona offline depois de instalada.

## Ficheiros
| Ficheiro | Papel |
|---|---|
| `index.html` | Estrutura da página |
| `styles.css` | Aspeto (tema escuro, pensado para palco) |
| `PROJETO.md` | Documento de projeto (decisões, convenções, arquitetura) — para continuar o desenvolvimento |
| `tools/` | Scripts: verificar, subir versão e publicar |
| `signalsmith-stretch.js` | Biblioteca Signalsmith Stretch (MIT) — velocidade e tom com alta qualidade |
| `app.js` | Toda a lógica: áudio, pads, setlists, armazenamento |
| `pitch-worklet.js` | Antigo processador de tom em tempo real (já não é usado) |
| `stretch-worker.js` | Calcula velocidade e tom antes de tocar (usa o Signalsmith Stretch) |
| `sw.js` | Service worker — guarda a app para funcionar sem internet |
| `manifest.webmanifest` + `icons/` | Nome e ícone quando instalada |

## 1. Publicar no GitHub Pages (uma vez)
1. Cria conta em github.com.
2. **New repository** → nome `palco` → Public → Create.
3. Na página do repositório: **Add file → Upload files** → arrasta *todo o conteúdo* desta pasta
   (incluindo a pasta `icons`) → **Commit changes**.
4. **Settings → Pages** → Source: *Deploy from a branch* → Branch: `main` / `(root)` → Save.
5. Ao fim de 1–2 minutos a app fica em `https://<o-teu-utilizador>.github.io/palco/`.

## 2. Instalar no iPad
1. Abre o endereço no **Safari** → Partilhar → **Adicionar ao ecrã principal**.
2. Abre a app pelo ícone (não pelo Safari) e importa as músicas lá dentro.
3. Testa em **modo de avião** antes de um espetáculo.

No Mac: Chrome (menu ⋮ → Transmitir, guardar e partilhar → Instalar página como app) ou Safari (Ficheiro → Adicionar à Dock).

## Usar
- **Setlists**: existe sempre a “Setlist 1”. “＋ Setlist” cria outra. Cada separador mostra o nome e, por baixo,
  quantas músicas tem e a duração total (minutos; a partir de 1 h, horas e minutos — cada música do ponto de início ao fim, à velocidade do pad). No fundo da setlist: Renomear, Limpar pads, Apagar (indisponíveis enquanto toca uma música dessa setlist). Os pads de cada setlist aparecem em grelha,
  numerados; o próximo (para o ▶ da barra e para o auto-play) tem a marca ▶. O separador da setlist que tem
  um pad a tocar fica com uma luz verde a percorrer o contorno.
  **Deslizar o dedo para o lado** na zona dos pads muda para a setlist seguinte (dedo para a esquerda) ou anterior
  (dedo para a direita), como as páginas do ecrã principal do iPad: a setlist segue o dedo e a vizinha aparece ao lado;
  ao largar, muda se passou de 1/3 do ecrã ou se foi um gesto rápido (senão volta). Na primeira e na última setlist
  estica um pouco e volta. No iPad e iPhone; não funciona no modo Editar.
- **Limpar pads da setlist** (fundo da setlist): deixa-a vazia. Os pads que só existiam nela são apagados
  (com as músicas, se nenhum outro pad as usar); os que estão noutras setlists continuam lá. A app avisa antes.
- **Pad “+”** (sempre o último da setlist, verde com contorno tracejado): escolhe músicas da app
  Ficheiros (iPad) ou do Finder (Mac). Cada música passa a ser um pad da setlist aberta. O pad “+” não conta
  para o número de músicas, não se move nas reordenações e não tem toque longo. No Mac também podes arrastar ficheiros. Reimportar uma música que já existe usa o mesmo pad.
- **Só toca um pad de cada vez.** Toque num pad: começa logo e o anterior termina de imediato.
  Toque no que está a tocar: **modo Público** — abre espaço às vozes do público: os graves (bombo, baixo)
  mantêm-se e os médios e agudos (coros, guitarras, teclados, pratos) descem (−12 dB por omissão, ajustável no editor
  em “Público”); o pad fica verde esbatido com a etiqueta **Público**. Outro toque volta ao som normal.
  As duas transições demoram meio segundo. O fade-out passa a ser só no ◣; tocar no pad durante o fade-out
  **reverte-o** (o volume volta ao que estava). Para cortar de imediato: ■, ou ◣ outra vez durante o fade.
  Um duplo toque rápido sem querer (menos de 0,7 s) conta só como um toque — também no ◣.
- **Cores**: todos os pads novos são azuis. O que está a tocar fica verde (laranja no fade-out, amarelo em pausa).
  A mesma música noutra setlist (ou repetida) mantém a sua cor e tem só uma luz amarelo-torrado a rodar.
  Depois de tocar fica com a sua cor mais escura e esbatida e o rótulo **PLAYED** (desaparece quando a app é fechada; em ⋯ também o podes limpar em todas as setlists).
- **Barra inferior** (sempre visível): ▶ tocar/retomar (toca o próximo da setlist) · ⏸ só pausa (em pausa não faz nada) ·
  ■ parar já · ◣ fade out (repetir = corte; em pausa, retoma no ponto onde parou e faz o fade a partir daí).
  A pausa guarda a posição exata; retomar (▶ ou tocar no pad) arranca a música de novo num leitor limpo a partir
  desse ponto, com uma entrada suave (no Safari, retomar o mesmo leitor faz o som engasgar). Ao lado, a **timeline**: arrasta o cursor para avançar/recuar; por cima
  do cursor vês o tempo decorrido e no fim da barra o tempo que falta. À direita, em grande, a **hora atual**, com segundos (no iPhone fica ao lado dos botões).
- **Auto-play** é uma opção de cada pad (no editor, desligada por omissão): se ativa, o pad arranca sozinho quando a
  música anterior da setlist termina — sozinha ou com fade-out (◣ ou toque no pad) — após o intervalo escolhido
  (padrão 1 s). O ■ Parar não dispara o auto-play. O pad mostra “AUTO”. Quando é o próximo e vai mesmo arrancar sozinho, o pad inteiro brilha e “respira” devagar
  (“a seguir”); nos últimos 15 s respira mais depressa, em laranja, mostra “arranca em N s” e o contorno do pad enche,
  no sentido dos ponteiros do relógio a partir do canto superior esquerdo, até ao arranque (inclui o intervalo e um fade-out em curso).
- **Toque longo** num pad (ou clique direito no Mac): editor, num só ecrã (sem scroll).
  - Nome, cor (uma linha), volume.
  - **Velocidade** (50–150 %, mantém o tom) e **Tom** (−12 a +12 meios-tons, mantém a velocidade) — na mesma linha,
    o tom muda logo, mesmo a tocar; a velocidade só com o pad parado; botões − / + (velocidade ±2 %, tom ±½ tom); ↺ repõe os dois. Se o Tom mostrar ⚠︎, o browser não o suporta (detalhe em ⋯).
  - **Arrancar sozinho** + intervalo (na mesma linha).
  - Ponto de início (“Usar posição atual” enquanto toca, “0:00”), repetir (loop), fade-in, fade-out (padrão 5 s).
  - Substituir música (indisponível enquanto o pad toca) · Mover para setlist (a lista inclui sempre “＋ Nova setlist”: com música a tocar é criada com nome automático; sem música, a app pergunta o nome). Ao mover o pad que está a tocar, a setlist de destino passa a ser a ativa e a luz do separador acompanha-o; mover outro pad não muda a setlist ativa · **Copiar para setlist** (o *mesmo* pad noutra setlist; alterações valem em todas).
  - Remover desta setlist / Apagar pad (ver abaixo) — indisponíveis enquanto o pad toca.
- **✎ Editar** (fundo laranja às riscas, “MODO EDIÇÃO”, pads a abanar): toque = editar (nunca toca);
  manter ~¼ s e arrastar = mudar de lugar (no Mac basta arrastar) — também os separadores das setlists, para mudar
  a ordem das setlists. A música que está a tocar não é afetada.
- **Dois desenhos de pads** (pequeno com − e grande com +, à esquerda do volume): tamanho dos pads em **7 níveis** —
  3 abaixo do padrão e 3 acima, sempre na mesma proporção (de metade ao dobro). A largura ajusta-se para encher o ecrã.
- **Nomes compridos**: o nome aparece completo — a letra encolhe o necessário para caber no pad (até 65% do
  tamanho normal, nunca abaixo de 12 px). Só se nem assim couber é que termina em “…”; nesse caso aumenta os pads.
- **⋯**: dois separadores — **Instruções** (toques nos pads, cores e sinais, controlos e gestos) e **Definições**, com três partes — **Definições** (opções de ligar/desligar,
  p. ex. **luz ao ritmo da música**: a luz do pad que está a tocar e o halo ficam mais fortes nos momentos intensos;
  desligada por omissão), **Ações** (verificar atualizações, cor padrão para todos, limpar PLAYED em todas as setlists)
  e **Informação** (versão, músicas guardadas, espaço usado, diagnóstico de áudio). A janela fica aberta enquanto usas os
  botões; fecha em **Fechar** ou tocando fora dela.

## Músicas e espaço
- Cada música é guardada **uma única vez** (cópia do ficheiro original, mesmo tamanho).
- Um pad pode estar em várias setlists. **Remover desta setlist** só o tira daí; se não estiver em mais nenhuma,
  o pad é apagado — e a música também, se nenhum outro pad a usar. A app avisa sempre antes.
- **Apagar uma setlist** apaga também os pads que só existiam nela (com aviso).
- **Substituir música** mantém definições e setlists; se o pad estiver a tocar, a nova entra no próximo arranque.

## Notas
- **Motor em memória** (v0.45): todas as músicas tocam a partir da memória — antes de tocar, a música é
  descodificada inteira e o som deixa de depender de leituras do ficheiro a meio (a causa dos engasgos). O Palco
  prepara sempre o próximo pad da setlist e o seguinte; ficam em memória só 3 músicas (~10 MB por minuto de música).
  Um pad que ainda não estava preparado (p. ex. o primeiro toque depois de abrir a app, ou fora da ordem da setlist)
  fica vermelho e mostra **A preparar…** durante um instante e arranca logo a seguir.
- **Velocidade e tom** (v1.1.8): calculados antes de tocar com o **Signalsmith Stretch** (biblioteca profissional,
  licença MIT — ficheiro `signalsmith-stretch.js`), com muito melhor qualidade do que antes. Mudam-se no editor
  **com o pad parado** (pode ser enquanto outro toca); a versão nova começa logo a ser preparada em segundo plano.
  Ao tocar um pad com velocidade/tom alterados que ainda não esteja pronto, o pad fica vermelho com “A preparar N%”
  (uns segundos numa música de 5 min). Pads a 100% e tom 0 não passam por nenhum processamento.
- **Voltar à app** (v0.36): no iPad, ir para outra app pode deixar o motor de som “mudo”. Ao voltar, o Palco
  reconstrói o motor de som no primeiro toque em que nada está a tocar (se algo continuou a tocar, não mexe).
- **Estabilidade do som** (v0.31): o som vai direto do ficheiro para a saída; o processador de tom só entra quando o
  tom do pad é diferente de 0. O ecrã só atualiza tempos e barras 4×/s. Em ⋯ aparece um diagnóstico com as falhas detetadas desde que a app abriu.
- No iPad: as músicas ficam dentro da app instalada (não no Safari normal); a app mantém o ecrã ligado;
  se mudares de app ou bloqueares o iPad, o som pára. Se não houver som, verifica o modo silencioso.
- **App Música**: uma web app não tem acesso à biblioteca da app Música. Músicas compradas no iTunes (sem DRM)
  podem ser exportadas no Mac para o iCloud Drive e importadas pela app Ficheiros. Músicas do Apple Music têm DRM.
- **Atualizar a app**: muda `APP_VERSION` e `APP_LABEL` (app.js) e, em sw.js, `CACHE = 'palco-vNN'` e `// LABEL:` — iguais —, carrega os ficheiros no GitHub e faz Commit. No iPad, ao abrir a app (com rede) aparece o botão verde
  **⟳ Atualizar para vX.Y.Z** na barra de cima, com a versão nova (no iPhone, só “⟳ vX.Y.Z”) (ou usa ⋯ → Verificar atualizações) — só atualiza quando nada está a tocar; toca nele e confirma a versão ao lado de “Palco” ou em ⋯.
  Não apagues o ícone da app para reinstalar: no iPad isso apaga as músicas guardadas.

## O que pode parar a música
- **Pela app (intencional):** tocar noutro pad (só toca um de cada vez), tocar no pad que está a tocar (fade-out),
  ◣ e ■, auto-play do pad seguinte, apagar/remover o pad que está a tocar, limpar ou apagar a setlist dele,
  — “Atualizar” a app só é possível quando nada está a tocar.
- **Pelo iPad (sistema):** chamadas e FaceTime, Siri, alarmes e temporizadores, outra app a tocar som, desligar
  auscultadores/colunas Bluetooth, sair da app ou bloquear o ecrã, falta de memória. Nestes casos a app marca o pad
  como “Pausa” e avisa: toca em **▶** (ou no pad) para continuar.
- Para palco: modo de avião ou Não Incomodar, Acesso Guiado, iPad ligado à corrente, outras apps fechadas.

## Cross-fade (v1.1.9)
- **Botão ◣◢** (laranja/verde) na barra de baixo: cross-fade **já** para a próxima música da setlist, com curva de
  potência constante (sem "buraco" de volume a meio). Duração: a do pad seguinte, se tiver cross-fade; senão 4 s.
- **No editor do pad**: “Cross-fade” + duração (1–12 s), independente do “Arrancar sozinho”.
  - Só cross-fade: ao tocares nesse pad com outra música a tocar, entra por cima dela em vez de a cortar.
  - Cross-fade + Arrancar sozinho: entra sozinho antes do fim da música anterior (o fim real, sem o silêncio final),
    com o intervalo substituído pelo cross-fade. A contagem “arranca em N s” já conta com isso.
- A música nova começa sem o silêncio inicial do ficheiro. Pausa a meio de um cross-fade: a que estava a sair termina.

## Duração do concerto (v1.2.3)
- **Toque no relógio** alterna entre **Hora atual** e **Duração concerto** (etiqueta pequena por cima; a duração
  aparece num azul suave). Mesmo formato: HH:MM:SS.
- O concerto começa ao fim de **8 min de música tocada** (v1.3.2), somando todas as músicas, tenham ou não chegado ao
  fim. Pausas e silêncios não somam. A duração conta desde a hora em que começou a primeira música dessa soma.
  Até lá, com música a tocar: “a calcular”.
- Termina sozinho ao fim de **1 h sem música a tocar** (a soma dos 8 min também volta a zero). Para recomeçar:
  ⋯ → Definições → “Recomeçar contagem do concerto” (volta a esperar por 8 min de música).
- **Fechar a app recomeça a contagem** (a soma dos 8 min e o concerto em curso), tal como limpa as marcas Played.
  Bloquear o iPad, mudar de app ou tocar em “Atualizar” não recomeça. Se for o próprio iPad a fechar a Palco em
  segundo plano, a contagem também recomeça (a app não consegue distinguir os dois casos).

## Confirmar antes de importar (v1.2.4)
- Opção em ⋯ → Definições (ligada por omissão). Depois de escolheres as músicas (podes escolher várias de uma vez),
  aparece a lista com o **nome completo**, duração, tamanho e formato de cada uma — todas marcadas. Desmarca as que
  não queres e toca em **Importar N** (desativado se não houver nenhuma marcada). Cancelar não importa nada.
- Avisos na lista: “Já está nesta setlist” e “Repetida nesta seleção” (não entram); “Pode não ser um ficheiro de áudio”
  (vem desmarcada). Uma música que já existe noutra setlist usa o mesmo pad, sem aviso. Botões em baixo.
- Também funciona ao arrastar ficheiros no Mac. Com a opção desligada, importa logo, como antes.

## Selecionar vários pads (v1.2.5)
- No modo **✎ Editar**, cada pad tem um **círculo** no canto superior esquerdo: toca nele para selecionar/desselecionar
  (o pad fica com contorno verde). Por cima dos pads, uma barra diz quantos estão selecionados, com **Todos** e
  **Limpar seleção**.
- Com pads selecionados, **tocar num pad selecionado** (ou no botão **Opções…** da barra) abre o **mesmo editor de um
  pad**, aplicado a todos (v1.2.7): cada definição que mudares (cor, volume, Público, velocidade, tom, auto-play,
  cross-fade, início, loop, fades) passa a valer para todos. O que difere entre eles aparece como **“vários”** (ou uma
  caixa com traço) até lhe tocares. No fundo: **Mover para setlist…**, **Copiar para setlist…** e **Retirar desta
  setlist**. Nome, “Substituir música” e “Usar posição atual” não aparecem (são de um pad só).
  Enquanto houver pads selecionados, tocar num pad **não** selecionado não abre nada (o círculo junta-o à seleção;
  arrastar continua a funcionar). Sem seleção, o toque abre o editor desse pad, como sempre. Seleção a laranja.
- Regras: copiar/mover não repete um pad que já esteja na setlist de destino; mover o pad que está a tocar leva a
  música com ele (como ao mover um só); retirar não mexe no pad que está a tocar; os pads que só existiam nesta setlist
  são apagados (pergunta antes). A seleção limpa-se ao sair do modo Editar ou ao mudar de setlist. Arrastar continua
  a mudar um pad de cada vez.


## Idioma: Português / English (v1.3.0)
- ⋯ → **Definições** → **Idioma · Language**: escolhe **Português** ou **English**. Toda a app muda logo (barras,
  pads, editor, avisos, Definições e Instruções), sem recarregar: o que está a tocar continua.
- A escolha fica guardada **neste aparelho** (cada iPad/iPhone/Mac tem a sua). Por omissão, português.
- Os nomes das músicas e das setlists não são traduzidos (são do utilizador).

## Sem zoom e sem scroll fora do sítio (v1.3.1)
- A app **não amplia**: pinça com dois dedos, duplo toque, pinça no trackpad do Mac, Ctrl/Cmd + roda e Cmd/Ctrl + / − / 0
  não fazem nada.
- O ecrã principal **não se mexe** nem faz o "elástico" do iOS: as barras de cima e de baixo ficam paradas, e puxar a
  grelha para baixo no topo (ou para cima no fim) não arrasta nada.
- Só faz scroll onde há conteúdo a mais: a **grelha de pads** (quando não cabem todos), os **separadores** das setlists
  (para o lado) e o **conteúdo das janelas** (editor, Definições, Instruções, importar). Os cursores (volume, barra de
  tempo, editor) funcionam como antes, tal como o deslize lateral para mudar de setlist.

## Ganho extra (v1.3.3)
- ⋯ → **Definições** → **Ganho extra**: barra de **0** (por omissão) a **+6 dB**, de 1 em 1. Põe o som mais forte do que o
  volume a 100%. Vale para todas as músicas, fica guardado no aparelho e pode mudar-se com música a tocar.
- Um limitador segura os picos para o som não distorcer. Numa música que já venha muito alta de origem, o ganho nota-se
  menos e o som fica mais comprimido: usa o valor mais baixo que chegue.
- Em **0**, o som sai exatamente como antes (não passa pelo limitador).

## Ganho por pad (v1.3.3)
- No editor do pad, por baixo do Volume, a barra **Ganho** (0 a **+6 dB**) põe só essa música mais forte. Começa em 0 em
  todos os pads, pode mudar-se com a música a tocar e, com vários pads selecionados, aplica-se a todos.
- Soma-se ao **Ganho extra** das Definições (no máximo +12 dB ao todo), com o mesmo limitador a proteger o som.
