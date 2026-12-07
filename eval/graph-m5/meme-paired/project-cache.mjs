import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [history,graph]=process.argv.slice(2);
const lib=dirname(process.env.MEME_RUNNER);
const {graphMain}=await import(pathToFileURL(join(lib,'graph/cli.js')));
const {recipe}=await import(pathToFileURL(join(lib,'graph/extractor.js')));
await graphMain('extract',['--history',history,'--graph',graph,'--max-calls','100000'],{
  recipe,async run(){return {model:'offline-missing-packet',usage:{},raw:'{"claims":[],"entities":[],"relations":[],"dependencies":[]}'};}
});
