import {execFile} from 'node:child_process';
import {access,chmod,mkdir,stat,symlink} from 'node:fs/promises';
import {constants} from 'node:fs';
import {userInfo} from 'node:os';
import {basename,delimiter,isAbsolute,resolve} from 'node:path';
import {promisify} from 'node:util';

const exec=promisify(execFile);
const envProgram='/usr/bin/env';
const marker='\0luoshu-environment\0';

export async function managedDevelopmentEnvironment(stateDir:string,environment:NodeJS.ProcessEnv):Promise<NodeJS.ProcessEnv> {
  const root=resolve(stateDir,'managed-agents');
  const paths=[root,resolve(root,'codex'),resolve(root,'pi'),resolve(root,'claude-code'),resolve(root,'opencode'),resolve(root,'xdg-config'),resolve(root,'xdg-data'),resolve(root,'xdg-cache')];
  await Promise.all(paths.map(async path=>{await mkdir(path,{recursive:true,mode:0o700});await chmod(path,0o700);}));
  const isolated={...environment};
  for(const key of ['OPENAI_API_KEY','ANTHROPIC_API_KEY','CLAUDE_CODE_OAUTH_TOKEN','GOOGLE_API_KEY','GEMINI_API_KEY','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN'])delete isolated[key];
  const hostHome=environment.HOME||environment.USERPROFILE;
  const hostXdgConfig=environment.XDG_CONFIG_HOME||(hostHome?resolve(hostHome,'.config'):undefined);
  const existing=async(path:string|undefined)=>{if(!path||!isAbsolute(path))return false;try{await stat(path);return true;}catch{return false;}};
  // Keep Agent state isolated while allowing normal developer CLIs to reuse
  // the credentials and config the device owner already approved. Model API
  // secrets above remain stripped from the child environment.
  const userConfig:[string,string|undefined][]=[
    ['GH_CONFIG_DIR',environment.GH_CONFIG_DIR||(hostXdgConfig?resolve(hostXdgConfig,'gh'):undefined)],
    ['GIT_CONFIG_GLOBAL',environment.GIT_CONFIG_GLOBAL||(hostHome?resolve(hostHome,'.gitconfig'):undefined)],
    ['NPM_CONFIG_USERCONFIG',environment.NPM_CONFIG_USERCONFIG||(hostHome?resolve(hostHome,'.npmrc'):undefined)],
    ['CARGO_HOME',environment.CARGO_HOME||(hostHome?resolve(hostHome,'.cargo'):undefined)],
    ['RUSTUP_HOME',environment.RUSTUP_HOME||(hostHome?resolve(hostHome,'.rustup'):undefined)],
    ['DOCKER_CONFIG',environment.DOCKER_CONFIG||(hostHome?resolve(hostHome,'.docker'):undefined)],
    ['CLOUDSDK_CONFIG',environment.CLOUDSDK_CONFIG||(hostXdgConfig?resolve(hostXdgConfig,'gcloud'):undefined)],
    ['AZURE_CONFIG_DIR',environment.AZURE_CONFIG_DIR||(hostHome?resolve(hostHome,'.azure'):undefined)],
    ['AWS_CONFIG_FILE',environment.AWS_CONFIG_FILE||(hostHome?resolve(hostHome,'.aws','config'):undefined)],
    ['AWS_SHARED_CREDENTIALS_FILE',environment.AWS_SHARED_CREDENTIALS_FILE||(hostHome?resolve(hostHome,'.aws','credentials'):undefined)],
    ['KUBECONFIG',environment.KUBECONFIG||(hostHome?resolve(hostHome,'.kube','config'):undefined)],
    ['TF_CLI_CONFIG_FILE',environment.TF_CLI_CONFIG_FILE||(hostHome?resolve(hostHome,'.terraformrc'):undefined)],
    ['PIP_CONFIG_FILE',environment.PIP_CONFIG_FILE||(hostXdgConfig?resolve(hostXdgConfig,'pip','pip.conf'):undefined)],
    ['BUNDLE_USER_CONFIG',environment.BUNDLE_USER_CONFIG||(hostHome?resolve(hostHome,'.bundle'):undefined)],
    ['COMPOSER_HOME',environment.COMPOSER_HOME||(hostHome?resolve(hostHome,'.composer'):undefined)],
    ['GNUPGHOME',environment.GNUPGHOME||(hostHome?resolve(hostHome,'.gnupg'):undefined)],
  ];
  for(const [key,path] of userConfig)if(await existing(path))isolated[key]=path!;
  if(hostHome&&await existing(resolve(hostHome,'.ssh'))){
    try{await symlink(resolve(hostHome,'.ssh'),resolve(root,'.ssh'),'dir');}catch{/* The managed directory may already have the link. */}
  }
  return {...isolated,HOME:root,CODEX_HOME:resolve(root,'codex'),PI_CODING_AGENT_DIR:resolve(root,'pi'),PI_CODING_AGENT_SESSION_DIR:resolve(root,'pi','sessions'),CLAUDE_CONFIG_DIR:resolve(root,'claude-code'),OPENCODE_DATA_DIR:resolve(root,'opencode'),XDG_CONFIG_HOME:resolve(root,'xdg-config'),XDG_DATA_HOME:resolve(root,'xdg-data'),XDG_CACHE_HOME:resolve(root,'xdg-cache')};
}

export class DevelopmentEnvironmentError extends Error {}

export async function findLocalExecutable(name:string,cwd:string,environment:NodeJS.ProcessEnv):Promise<string|undefined> {
  if(environment.PATH===undefined)return undefined;
  const executable=name==='claude_code'?'claude':name;
  for(const directory of environment.PATH.split(delimiter)){
    const candidate=resolve(cwd,directory,executable);
    try {
      await access(candidate,constants.X_OK);
      if((await stat(candidate)).isFile())return candidate;
    } catch { /* The next PATH entry may contain the executable. */ }
  }
}

function parseEnvironment(output:string):NodeJS.ProcessEnv {
  return Object.fromEntries(output.split('\0').flatMap(entry=>{
    const split=entry.indexOf('=');
    return split>0?[[entry.slice(0,split),entry.slice(split+1)]]:[];
  }));
}

/** Resolve the owner's exported Shell environment inside the actual project. */
export async function readDevelopmentEnvironment(cwd:string,options:{shell?:string;environment?:NodeJS.ProcessEnv}={}):Promise<NodeJS.ProcessEnv> {
  const account=userInfo(),shell=options.shell??account.shell;
  const base={HOME:account.homedir,TERM:'xterm-256color',...options.environment??process.env,SHELL:shell??undefined,PWD:cwd};
  const capture=async(executable:string,args:string[],env:NodeJS.ProcessEnv,label:string)=>{
    try {return (await exec(executable,args,{cwd,env,timeout:3_500,maxBuffer:1024*1024,killSignal:'SIGKILL'})).stdout;}
    catch {throw new DevelopmentEnvironmentError(`无法加载${label}。请在设备上检查该目录的环境配置。`);}
  };
  if(!shell)throw new DevelopmentEnvironmentError('设备账号没有配置 Shell。');
  // Bash reads the user's bashrc in an interactive terminal. zsh and fish also
  // load their login configuration. Ignore banners printed by shell startup.
  const flags=basename(shell)==='bash'?'-ic':'-lic';
  const output=await capture(shell,[flags,`/usr/bin/printf '\\0luoshu-environment\\0'; exec ${envProgram} -0`],base,'本机 Shell 环境');
  const start=output.lastIndexOf(marker);
  if(start<0)throw new DevelopmentEnvironmentError('本机 Shell 初始化提前退出，无法读取开发环境。');
  let environment=parseEnvironment(output.slice(start+marker.length));
  for(const tool of ['mise','direnv']){
    const executable=await findLocalExecutable(tool,cwd,environment);
    if(!executable)continue;
    const args=tool==='mise'?['exec','--',envProgram,'-0']:['exec',cwd,envProgram,'-0'];
    environment=parseEnvironment(await capture(executable,args,environment,`${tool} 项目环境`));
  }
  return {...environment,PWD:cwd};
}
