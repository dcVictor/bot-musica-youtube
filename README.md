# Bot de música do YouTube para Google Meet

Abre um Chrome controlado pelo Playwright, entra na chamada do Meet e troca o
microfone e a câmera do bot por dispositivos virtuais criados no navegador:

- **câmera**: mostra o vídeo do YouTube (até 720p). Quando é só música, mostra
  um cartão com o nome da faixa e um equalizador animado;
- **microfone**: o som do vídeo/música.

Os vídeos são baixados com `yt-dlp` (vídeo e áudio em arquivos separados, sem
precisar de ffmpeg). Você controla pelo **chat do Meet** ou pelo **terminal**.

## Requisitos

- Node.js 18+ e Google Chrome
- Python com `yt-dlp`: `python -m pip install -U "yt-dlp[default]"`
- `npm install` na pasta do projeto

## Uso

```powershell
git clone https://github.com/dcVictor/bot-musica-youtube.git
cd bot-musica-youtube
npm install
npm start -- https://meet.google.com/abc-defg-hij
```

Opções: `--nome="DJ Bot"`, `--volume=40` (0–100), `--ouvir` (não silencia a janela do bot).

### Atualizar/reiniciar sem sair da chamada

O Chrome do bot roda separado do programa. Então:

- **`Ctrl+C`** no terminal fecha só o programa: o bot **continua na chamada** e a
  música/vídeo atual continua tocando.
- **`npm start`** de novo reconecta ao mesmo Chrome, **sem pedir para entrar de novo**,
  recupera a fila (`estado.json`) e responde os comandos que chegaram no chat
  enquanto o programa estava fechado. É assim que se aplica uma atualização do código.
- Para tirar o bot da chamada: digite **`sair`** no terminal do bot, ou rode `npm run parar`.
- `reentrar` (no terminal) recarrega a página e entra de novo na chamada.

Observação: só o código do programa (`bot.js`, `serve.js`) é atualizado assim.
Mudanças em `audio-shim.js` (câmera/microfone virtuais) só valem depois de `reentrar`.
O Chrome do bot aceita controle pela porta local 9333 (só deste computador).

O bot entra como **convidado** com o nome "Bot de Música" e pede para participar:
**alguém na chamada precisa clicar em "Admitir"**. Se a reunião só aceita contas
da organização, faça login uma vez no perfil do bot:

```powershell
npm run login
```

(faça login, feche a janela; o login fica salvo em `perfil-chrome/`).
O Google às vezes bloqueia login em navegador automatizado. Se acontecer, use o modo convidado.

## Comandos (no chat do Meet, ou sem o `!` no terminal)

| Comando | O que faz |
|---|---|
| `!play <nome ou link>` | busca no YouTube e passa o **vídeo na câmera** com som / põe na fila |
| `!audio <nome ou link>` | só o som (baixa mais rápido); a câmera mostra o cartão da música |
| `!skip` | pula a música |
| `!pause` / `!resume` | pausa / continua |
| `!stop` | para e limpa a fila |
| `!fila` | mostra a fila |
| `!tocando` | música atual e tempo |
| `!vol 30` | volume de 0 a 100 |
| `!ajuda` | lista os comandos |

## Dicas

- Se a música chegar picotada ou abafada, desative **Cancelamento de ruído** nas
  configurações de áudio do Meet na janela do bot.
- Não feche nem **minimize** a janela do Chrome do bot (minimizada, o Chrome
  pode parar de desenhar a câmera). Pode deixar atrás de outras janelas.
  Para tirar o bot da chamada, `sair` no terminal ou `npm run parar`.
- O `!play` baixa o vídeo inteiro antes de começar: vídeos longos demoram mais
  (limite de 400 MB por arquivo).
- `npm run test:audio` testa câmera + microfone offline (precisa de um vídeo já em `cache/`).
- `npm run test:reconexao` testa entrar, tocar, fechar o programa e reconectar, usando
  um Meet falso local (`teste/fake-meet.html`), sem entrar em nenhuma chamada de verdade.
- As músicas ficam em `cache/`; pode apagar quando quiser.
- Use só para uso pessoal: baixar conteúdo do YouTube pode violar os termos de uso dele.
