# Moriarty

Moriarty é um assistente independente de engenharia de software com IA para Visual Studio Code e VSCodium, distribuído sob a licença MIT. O projeto surgiu de um fork do Twinny e evoluiu com foco na execução confiável de agentes, no controle pelo desenvolvedor e na liberdade de escolher modelos de IA.

A [documentação principal em inglês](README.md) contém as instruções atuais de instalação, os recursos disponíveis, a configuração de provedores e os procedimentos de desenvolvimento. A tradução completa será atualizada conforme a documentação evoluir.

## Instalação

```sh
git clone https://github.com/AtomBalmBaby/Moriarty.git
cd Moriarty
npm ci
npm run vscode:package
```

Instale o arquivo `moriarty.vsix` no editor usando a opção de instalação de VSIX. Consulte o [README principal](README.md) para requisitos e informações de compatibilidade.

## Licença e agradecimentos

Moriarty é distribuído sob a [licença MIT](LICENSE), preservando os avisos de direitos autorais e de licença existentes. Agradecemos a Richard Macarthy e aos colaboradores do [Twinny](https://github.com/twinnydotdev/twinny) pelo trabalho que serviu de base para este projeto independente.
