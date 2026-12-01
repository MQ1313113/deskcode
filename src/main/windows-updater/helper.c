/* DeskCode Windows updater. Build with scripts/build-windows-updater.mjs.
 * GUI subsystem; no cmd, PowerShell, tasklist or PID polling. All paths are UTF-16
 * environment values. The parent must stay alive until the ready acknowledgement.
 * No auto-elevation, forced parent termination, registry patching or failure restart.
 */
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#define _WIN32_WINNT 0x0601
#include <windows.h>
#include <shellapi.h>
#include <bcrypt.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <wchar.h>
#include <string.h>

#define CAP 32768
#define WAIT_MS 60000
#define INSTALL_MS 600000
#define REGKEY L"Software\\449b313d-1c20-4c5e-8cdd-2c697cb3c01e"
#define UNKEY L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\449b313d-1c20-4c5e-8cdd-2c697cb3c01e"
static wchar_t target[CAP], source[CAP], parentExe[CAP], logPath[CAP], readyPath[CAP], resultPath[CAP], cancelPath[CAP], backup[CAP], version[128];
static HANDLE parent = NULL, mutex = NULL;
static ULONGLONG deadline;
static BOOL acknowledged = FALSE;
static const char *failure = "preflight-failed";
static DWORD failureError = 0;

typedef struct Change { wchar_t *dest, *saved; BOOL oldMoved, newMoved; struct Change *next; } Change;
static Change *changes = NULL;
static void logLine(const char *text) {
  HANDLE f = CreateFileW(logPath, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (f == INVALID_HANDLE_VALUE) return;
  SYSTEMTIME t; GetLocalTime(&t); char b[1024];
  int n = snprintf(b, sizeof(b), "[%04d-%02d-%02d %02d:%02d:%02d] %s (win32=%lu)\r\n", t.wYear,t.wMonth,t.wDay,t.wHour,t.wMinute,t.wSecond,text,(unsigned long)GetLastError());
  if(n<0)n=0;if((size_t)n>=sizeof(b))n=(int)sizeof(b)-1;
  DWORD written; WriteFile(f,b,(DWORD)n,&written,NULL); FlushFileBuffers(f); CloseHandle(f);
}
static void logFilePath(const char *event,const wchar_t *path) {
  DWORD saved=GetLastError();int n=WideCharToMultiByte(CP_UTF8,0,path,-1,NULL,0,NULL,NULL);if(n<=0)return;
  char *b=malloc(n+strlen(event)+4);if(!b)return;strcpy(b,event);strcat(b,": ");
  WideCharToMultiByte(CP_UTF8,0,path,-1,b+strlen(b),n,NULL,NULL);SetLastError(saved);logLine(b);free(b);SetLastError(saved);
}
static BOOL fail(const char *why) { failure = why; failureError = GetLastError(); logLine(why); return FALSE; }
static BOOL env(const wchar_t *key, wchar_t *out, DWORD size) { DWORD n = GetEnvironmentVariableW(key,out,size); return n > 0 && n < size; }
static BOOL exists(const wchar_t *p) { return GetFileAttributesW(p) != INVALID_FILE_ATTRIBUTES; }
static BOOL absolute(const wchar_t *p) { return wcslen(p)>3 && ((p[1]==L':' && p[2]==L'\\') || (p[0]==L'\\' && p[1]==L'\\')); }
static BOOL pathJoin(wchar_t *out, const wchar_t *a, const wchar_t *b) {
  if (wcslen(a)+wcslen(b)+2 >= CAP) { SetLastError(ERROR_FILENAME_EXCED_RANGE); return FALSE; }
  wcscpy(out,a); if(out[wcslen(out)-1]!=L'\\') wcscat(out,L"\\"); wcscat(out,b); return TRUE;
}
static BOOL samePath(const wchar_t *a,const wchar_t *b) {
  HANDLE x=CreateFileW(a,0,FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,NULL,OPEN_EXISTING,FILE_FLAG_BACKUP_SEMANTICS,NULL);
  HANDLE y=CreateFileW(b,0,FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,NULL,OPEN_EXISTING,FILE_FLAG_BACKUP_SEMANTICS,NULL);
  BY_HANDLE_FILE_INFORMATION ix,iy; BOOL equal=FALSE;
  if(x!=INVALID_HANDLE_VALUE && y!=INVALID_HANDLE_VALUE && GetFileInformationByHandle(x,&ix) && GetFileInformationByHandle(y,&iy))
    equal=ix.dwVolumeSerialNumber==iy.dwVolumeSerialNumber && ix.nFileIndexHigh==iy.nFileIndexHigh && ix.nFileIndexLow==iy.nFileIndexLow;
  if(x!=INVALID_HANDLE_VALUE)CloseHandle(x); if(y!=INVALID_HANDLE_VALUE)CloseHandle(y);
  return equal;
}
static BOOL mkdirs(const wchar_t *p) {
  wchar_t *b=_wcsdup(p); if(!b)return FALSE;
  for(wchar_t *s=b+3;*s;s++) if(*s==L'\\') { *s=0; if(!CreateDirectoryW(b,NULL)&&GetLastError()!=ERROR_ALREADY_EXISTS){free(b);return FALSE;} *s=L'\\'; }
  BOOL ok=CreateDirectoryW(b,NULL)||GetLastError()==ERROR_ALREADY_EXISTS; free(b); return ok;
}
static BOOL ensureParent(const wchar_t *p) {
  wchar_t *b=_wcsdup(p); if(!b)return FALSE; wchar_t *s=wcsrchr(b,L'\\'); if(!s){free(b);return FALSE;} *s=0; BOOL ok=mkdirs(b);free(b);return ok;
}
/* Reject reparse points in existing ancestry, not just the leaf. A redirected
 * installation/backup must not mutate an unrelated directory during rollback. */
static BOOL noReparse(const wchar_t *p) {
  wchar_t *b=_wcsdup(p); if(!b)return FALSE;
  for(wchar_t *s=b+3;;s++) if(*s==L'\\'||!*s) { wchar_t c=*s;*s=0;DWORD a=GetFileAttributesW(b);*s=c;
    if(a!=INVALID_FILE_ATTRIBUTES && (a&FILE_ATTRIBUTE_REPARSE_POINT)){free(b);SetLastError(ERROR_REPARSE_TAG_INVALID);return FALSE;} if(!c)break;
  } free(b);return TRUE;
}
static BOOL regString(HKEY root,const wchar_t *key,const wchar_t *name,wchar_t *out,DWORD cap) {
  HKEY k; if(RegOpenKeyExW(root,key,0,KEY_READ|KEY_WOW64_64KEY,&k)!=ERROR_SUCCESS)return FALSE;
  DWORD type=0,size=cap*sizeof(wchar_t); LONG r=RegQueryValueExW(k,name,NULL,&type,(BYTE*)out,&size);RegCloseKey(k);
  if(r!=ERROR_SUCCESS||type!=REG_SZ||size<2||size>cap*sizeof(wchar_t))return FALSE;out[cap-1]=0;return TRUE;
}
/* Per-machine or ambiguous installed layouts are manual-only. A ZIP copy at a
 * different location from a registered installation remains portable. */
static const wchar_t *kind(const wchar_t *dir) {
  wchar_t p[CAP],registered[CAP];
  if(regString(HKEY_LOCAL_MACHINE,REGKEY,L"InstallLocation",registered,CAP)&&samePath(dir,registered))return L"blocked";
  BOOL user=regString(HKEY_CURRENT_USER,REGKEY,L"InstallLocation",registered,CAP)&&samePath(dir,registered);
  pathJoin(p,dir,L"Uninstall DeskCode.exe"); BOOL uninstall=exists(p);
  if(user&&uninstall)return L"installed";
  if(user||uninstall)return L"blocked";
  return L"portable";
}
static BOOL mutexName(const wchar_t *path,wchar_t *name) {
  HANDLE dir=CreateFileW(path,0,FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,NULL,OPEN_EXISTING,FILE_FLAG_BACKUP_SEMANTICS,NULL);BY_HANDLE_FILE_INFORMATION info;
  if(dir==INVALID_HANDLE_VALUE)return FALSE;BOOL ok=GetFileInformationByHandle(dir,&info);CloseHandle(dir);if(!ok)return FALSE;
  swprintf(name,128,L"Local\\DeskCodeUpdate-%lx-%lx-%lx",(unsigned long)info.dwVolumeSerialNumber,(unsigned long)info.nFileIndexHigh,(unsigned long)info.nFileIndexLow);return TRUE;
}
static BOOL cancelled(void) { return exists(cancelPath); }
static BOOL withinDeadline(void) {
  if(cancelled()){SetLastError(ERROR_CANCELLED);return fail("cancelled");}
  if(GetTickCount64()>=deadline){SetLastError(ERROR_TIMEOUT);return fail("installation-timeout");}return TRUE;
}
static BOOL writeStatus(const wchar_t *path,const char *phase,const char *reason) {
  wchar_t tmp[CAP];if(wcslen(path)+5>=CAP)return FALSE;wcscpy(tmp,path);wcscat(tmp,L".tmp");
  HANDLE f=CreateFileW(tmp,GENERIC_WRITE,0,NULL,CREATE_ALWAYS,FILE_ATTRIBUTE_NORMAL,NULL);if(f==INVALID_HANDLE_VALUE)return FALSE;
  char b[512];int n=snprintf(b,sizeof(b),"{\"phase\":\"%s\",\"reason\":\"%s\",\"win32\":%lu}\n",phase,reason,(unsigned long)failureError);
  DWORD w;BOOL ok=WriteFile(f,b,(DWORD)n,&w,NULL)&&w==(DWORD)n&&FlushFileBuffers(f);CloseHandle(f);
  return ok&&MoveFileExW(tmp,path,MOVEFILE_REPLACE_EXISTING|MOVEFILE_WRITE_THROUGH);
}
static BOOL sha256Handle(HANDLE f,const wchar_t *expected) {
  BCRYPT_ALG_HANDLE alg=NULL;BCRYPT_HASH_HANDLE hash=NULL;DWORD size=0,got=0;BYTE *obj=NULL,digest[32],*buf=NULL;BOOL ok=FALSE;
  if(wcslen(expected)!=64)return FALSE;
  if(BCryptOpenAlgorithmProvider(&alg,BCRYPT_SHA256_ALGORITHM,NULL,0)<0)goto done;
  if(BCryptGetProperty(alg,BCRYPT_OBJECT_LENGTH,(BYTE*)&size,sizeof(size),&got,0)<0)goto done;
  obj=malloc(size);buf=malloc(1024*1024);if(!obj||!buf)goto done;
  if(BCryptCreateHash(alg,&hash,obj,size,NULL,0,0)<0)goto done;
  LARGE_INTEGER zero;zero.QuadPart=0;if(!SetFilePointerEx(f,zero,NULL,FILE_BEGIN))goto done;
  for(;;){DWORD n;if(!ReadFile(f,buf,1024*1024,&n,NULL))goto done;if(!n)break;
    if(GetTickCount64()>=deadline||cancelled()){SetLastError(ERROR_TIMEOUT);goto done;}
    if(BCryptHashData(hash,buf,n,0)<0)goto done;
  }
  if(BCryptFinishHash(hash,digest,32,0)<0)goto done;
  wchar_t hex[65];for(int i=0;i<32;i++)swprintf(hex+2*i,3,L"%02x",digest[i]);
  ok=_wcsicmp(hex,expected)==0;
 done: if(hash)BCryptDestroyHash(hash);if(alg)BCryptCloseAlgorithmProvider(alg,0);free(obj);free(buf);return ok;
}
static BOOL sha256File(const wchar_t *p,const wchar_t *expected) {
  HANDLE f=CreateFileW(p,GENERIC_READ,FILE_SHARE_READ,NULL,OPEN_EXISTING,FILE_ATTRIBUTE_NORMAL,NULL);
  if(f==INVALID_HANDLE_VALUE)return FALSE;BOOL ok=sha256Handle(f,expected);CloseHandle(f);return ok;
}
/* Small bounded JSON reader used only for ASAR metadata. It follows the exact
 * root files/package.json entry instead of substring-matching a dependency. */
typedef struct { int start,end,next; char type; } Tok;
typedef struct { const char *s;int len,pos,count,cap;Tok *t; } Json;
static void ws(Json *j){while(j->pos<j->len&&strchr(" \t\r\n",j->s[j->pos]))j->pos++;}
static int value(Json *j,int depth) {
  ws(j);if(depth>128||j->pos>=j->len||j->count>=j->cap)return -1;
  int i=j->count++;Tok *t=&j->t[i];t->start=j->pos;t->type=j->s[j->pos++];
  if(t->type=='"') {while(j->pos<j->len){char c=j->s[j->pos++];if(c=='\\'){if(j->pos>=j->len)return -1;j->pos++;}else if(c=='"')goto finish;}return -1;}
  if(t->type=='{'||t->type=='[') {char end=t->type=='{'?'}':']';ws(j);if(j->pos<j->len&&j->s[j->pos]==end){j->pos++;goto finish;}
    for(;;){if(t->type=='{'&&(j->pos>=j->len||j->s[j->pos]!='"'))return -1;if(value(j,depth+1)<0)return -1;ws(j);
      if(t->type=='{'){if(j->pos>=j->len||j->s[j->pos++]!=':')return -1;if(value(j,depth+1)<0)return -1;ws(j);}
      if(j->pos>=j->len)return -1;char c=j->s[j->pos++];if(c==end)break;if(c!=',')return -1;ws(j);
    }
  }else {while(j->pos<j->len&&!strchr(",}] \t\r\n",j->s[j->pos]))j->pos++;}
 finish:t->end=j->pos;t->next=j->count;return i;
}
static int member(Json *j,int obj,const char *key) {
  if(obj<0||j->t[obj].type!='{')return -1;size_t len=strlen(key);
  for(int i=obj+1;i<j->t[obj].next;){int v=i+1;if(v>=j->count)return -1;
    if(j->t[i].type=='"'&&(size_t)(j->t[i].end-j->t[i].start-2)==len&&!strncmp(j->s+j->t[i].start+1,key,len))return v;
    i=j->t[v].next;
  }return -1;
}
static BOOL tokenString(Json *j,int t,char *out,size_t cap) {
  if(t<0||j->t[t].type!='"')return FALSE;int n=j->t[t].end-j->t[t].start-2;if(n<0||(size_t)n>=cap)return FALSE;
  memcpy(out,j->s+j->t[t].start+1,n);out[n]=0;return strchr(out,'\\')==NULL;
}
static BOOL readAt(HANDLE f,ULONGLONG at,void *p,DWORD n) { LARGE_INTEGER x;x.QuadPart=at;DWORD got;return SetFilePointerEx(f,x,NULL,FILE_BEGIN)&&ReadFile(f,p,n,&got,NULL)&&got==n; }
static BOOL asarVersion(const wchar_t *dir,const wchar_t *expected) {
  wchar_t p[CAP];pathJoin(p,dir,L"resources\\app.asar");HANDLE f=CreateFileW(p,GENERIC_READ,FILE_SHARE_READ,NULL,OPEN_EXISTING,0,NULL);if(f==INVALID_HANDLE_VALUE)return FALSE;
  uint32_t h[4];LARGE_INTEGER total;char *header=NULL,*pkg=NULL;Tok *tokens=NULL;BOOL ok=FALSE;
  if(!GetFileSizeEx(f,&total)||!readAt(f,0,h,16)||h[0]!=4||h[3]<2||h[3]>32*1024*1024||h[1]<h[3]+8||h[1]>h[3]+12)goto done;
  header=malloc(h[3]+1);tokens=calloc(h[3]/2+16,sizeof(Tok));if(!header||!tokens||!readAt(f,16,header,h[3]))goto done;header[h[3]]=0;
  Json j={header,(int)h[3],0,0,(int)(h[3]/2+16),tokens};if(value(&j,0)<0)goto done;
  int meta=member(&j,member(&j,0,"files"),"package.json"),s=member(&j,meta,"size"),o=member(&j,meta,"offset");char offset[64];
  if(s<0||!tokenString(&j,o,offset,sizeof(offset)))goto done;
  ULONGLONG size=strtoull(header+j.t[s].start,NULL,10),at=8ULL+h[1]+strtoull(offset,NULL,10);
  if(size<2||size>1024*1024||at>=(ULONGLONG)total.QuadPart||size>(ULONGLONG)total.QuadPart-at)goto done;
  pkg=malloc(size+1);if(!pkg||!readAt(f,at,pkg,(DWORD)size))goto done;pkg[size]=0;free(tokens);tokens=calloc(size/2+16,sizeof(Tok));if(!tokens)goto done;
  Json k={pkg,(int)size,0,0,(int)(size/2+16),tokens};if(value(&k,0)<0)goto done;
  char name[64],v[128],want[128];if(!tokenString(&k,member(&k,0,"name"),name,sizeof(name))||strcmp(name,"deskcode")||!tokenString(&k,member(&k,0,"version"),v,sizeof(v)))goto done;
  if(!WideCharToMultiByte(CP_UTF8,0,expected,-1,want,sizeof(want),NULL,NULL))goto done;ok=!strcmp(want,v);
 done:free(header);free(pkg);free(tokens);CloseHandle(f);return ok;
}
static DWORD CALLBACK copyProgress(LARGE_INTEGER a,LARGE_INTEGER b,LARGE_INTEGER c,LARGE_INTEGER d,DWORD e,DWORD f,HANDLE g,HANDLE h,LPVOID data) {
  (void)a;(void)b;(void)c;(void)d;(void)e;(void)f;(void)g;(void)h;(void)data;
  return cancelled()||GetTickCount64()>=deadline?PROGRESS_CANCEL:PROGRESS_CONTINUE;
}
static BOOL copyTree(const wchar_t *rel) {
  wchar_t dir[CAP],pattern[CAP];if(!pathJoin(dir,source,rel)||!pathJoin(pattern,dir,L"*"))return fail("source-path-too-long");
  WIN32_FIND_DATAW data;HANDLE f=FindFirstFileW(pattern,&data);if(f==INVALID_HANDLE_VALUE)return fail("source-enumeration-failed");BOOL ok=TRUE;
  do { if(!wcscmp(data.cFileName,L".")||!wcscmp(data.cFileName,L".."))continue;
    if(!withinDeadline()){ok=FALSE;break;}
    if(data.dwFileAttributes&FILE_ATTRIBUTE_REPARSE_POINT){ok=fail("source-reparse-point");break;}
    wchar_t r[CAP],src[CAP],dest[CAP],save[CAP],tmp[CAP];
    if(*rel){if(!pathJoin(r,rel,data.cFileName)){ok=FALSE;break;}}else wcscpy(r,data.cFileName);
    if(!pathJoin(src,source,r)||!pathJoin(dest,target,r)||!pathJoin(save,backup,r)||!noReparse(dest)){ok=fail("unsafe-target-path");break;}
    if(data.dwFileAttributes&FILE_ATTRIBUTE_DIRECTORY){if(!mkdirs(dest)||!copyTree(r)){ok=FALSE;break;}continue;}
    if(!ensureParent(dest)||!ensureParent(save)||!pathJoin(tmp,backup,L"copy.tmp")){ok=fail("create-directory-failed");break;}
    BOOL cancel=FALSE;
    if(!CopyFileExW(src,tmp,copyProgress,NULL,&cancel,COPY_FILE_FAIL_IF_EXISTS)){logFilePath("copy failed",src);ok=fail("file-copy-failed");break;}
    if(!withinDeadline()){DeleteFileW(tmp);ok=FALSE;break;}
    Change *c=calloc(1,sizeof(Change));if(!c){DeleteFileW(tmp);ok=fail("out-of-memory");break;}
    c->dest=_wcsdup(dest);c->saved=_wcsdup(save);c->next=changes;changes=c;
    if(!c->dest||!c->saved){ok=fail("out-of-memory");break;}
    if(exists(dest)){if(!MoveFileExW(dest,save,MOVEFILE_WRITE_THROUGH)){logFilePath("locked old file",dest);ok=fail("old-file-locked");break;}c->oldMoved=TRUE;}
    if(!MoveFileExW(tmp,dest,MOVEFILE_WRITE_THROUGH)){logFilePath("replace failed",dest);ok=fail("replace-file-failed");break;}c->newMoved=TRUE;
  }while(FindNextFileW(f,&data));
  DWORD err=GetLastError();FindClose(f);if(ok&&err!=ERROR_NO_MORE_FILES){SetLastError(err);return fail("source-enumeration-failed");}return ok;
}
static BOOL rollback(void) {
  BOOL ok=TRUE;logLine("rolling back changed files; backup retained for manual recovery");
  for(Change *c=changes;c;c=c->next){if(c->newMoved&&!DeleteFileW(c->dest)){logFilePath("rollback delete failed",c->dest);ok=FALSE;}
    if(c->oldMoved&&!MoveFileExW(c->saved,c->dest,MOVEFILE_WRITE_THROUGH)){logFilePath("rollback restore failed; old copy remains",c->saved);ok=FALSE;}
  }return ok;
}
/* Win32 argument quoting. NSIS /D= is intentionally unquoted and LAST per its
 * parser; CreateProcess has an explicit application path and never a shell. */
static wchar_t *quoted(const wchar_t *s) {
  wchar_t *q=calloc(2*wcslen(s)+3,sizeof(wchar_t));if(!q)return NULL;wchar_t *d=q;*d++='"';
  for(const wchar_t *p=s;*p;){int n=0;while(*p==L'\\'){n++;p++;}
    if(*p==L'"'||!*p){for(int i=0;i<n*2;i++)*d++=L'\\';if(*p==L'"'){*d++=L'\\';*d++=*p++;}}
    else {for(int i=0;i<n;i++)*d++=L'\\';*d++=*p++;}
  }*d++='"';*d=0;return q;
}
static BOOL runInstaller(HANDLE pinned) {
  wchar_t *q=quoted(source),*cmd=calloc(wcslen(source)*2+wcslen(target)+128,sizeof(wchar_t));if(!q||!cmd){free(q);free(cmd);return fail("out-of-memory");}
  swprintf(cmd,wcslen(source)*2+wcslen(target)+128,L"%ls /S --updated --keep-shortcuts /D=%ls",q,target);free(q);
  HANDLE job=CreateJobObjectW(NULL,NULL);JOBOBJECT_EXTENDED_LIMIT_INFORMATION limit;ZeroMemory(&limit,sizeof(limit));limit.BasicLimitInformation.LimitFlags=JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if(!job||!SetInformationJobObject(job,JobObjectExtendedLimitInformation,&limit,sizeof(limit))){free(cmd);if(job)CloseHandle(job);return fail("installer-job-failed");}
  STARTUPINFOW si;PROCESS_INFORMATION pi;ZeroMemory(&si,sizeof(si));ZeroMemory(&pi,sizeof(pi));si.cb=sizeof(si);si.dwFlags=STARTF_USESHOWWINDOW;si.wShowWindow=SW_HIDE;
  BOOL started=CreateProcessW(source,cmd,NULL,NULL,FALSE,CREATE_SUSPENDED|CREATE_NO_WINDOW,NULL,NULL,&si,&pi);free(cmd);
  if(!started){CloseHandle(job);return fail("installer-launch-failed");}
  if(!AssignProcessToJobObject(job,pi.hProcess)){TerminateProcess(pi.hProcess,1);CloseHandle(pi.hThread);CloseHandle(pi.hProcess);CloseHandle(job);return fail("installer-job-failed");}
  ResumeThread(pi.hThread);CloseHandle(pi.hThread);BOOL ok=TRUE;
  for(;;){DWORD w=WaitForSingleObject(pi.hProcess,250);if(w==WAIT_OBJECT_0)break;if(w!=WAIT_TIMEOUT||!withinDeadline()){ok=FALSE;break;}}
  DWORD code=1;if(ok&&(!GetExitCodeProcess(pi.hProcess,&code)||code!=0)){SetLastError(code);ok=fail("installer-nonzero-exit");}
  /* NSIS must not leave a background installer/uninstaller behind. */
  while(ok){JOBOBJECT_BASIC_ACCOUNTING_INFORMATION a;if(!QueryInformationJobObject(job,JobObjectBasicAccountingInformation,&a,sizeof(a),NULL)){ok=fail("installer-job-query-failed");break;}
    if(!a.ActiveProcesses)break;if(!withinDeadline()){ok=FALSE;break;}Sleep(100);
  }
  CloseHandle(pi.hProcess);CloseHandle(job);(void)pinned;return ok;
}
static BOOL restart(void) {
  wchar_t exe[CAP];pathJoin(exe,target,L"DeskCode.exe");wchar_t *q=quoted(exe);if(!q)return fail("restart-out-of-memory");
  /* Do not leak helper-only Electron/Node flags into the new GUI app. */
  SetEnvironmentVariableW(L"ELECTRON_RUN_AS_NODE",NULL);SetEnvironmentVariableW(L"NODE_OPTIONS",NULL);SetEnvironmentVariableW(L"NODE_INSPECT",NULL);
  STARTUPINFOW si;PROCESS_INFORMATION pi;ZeroMemory(&si,sizeof(si));ZeroMemory(&pi,sizeof(pi));si.cb=sizeof(si);
  BOOL ok=CreateProcessW(exe,q,NULL,NULL,FALSE,0,NULL,target,&si,&pi);free(q);
  if(!ok)return fail("restart-launch-failed");CloseHandle(pi.hThread);CloseHandle(pi.hProcess);logLine("verified application launched exactly once");return TRUE;
}
int WINAPI wWinMain(HINSTANCE a,HINSTANCE b,PWSTR cmd,int show) {
  (void)a;(void)b;(void)cmd;(void)show;int argc;wchar_t **argv=CommandLineToArgvW(GetCommandLineW(),&argc);
  if(argc==3&&!wcscmp(argv[1],L"--probe")) {wchar_t dir[CAP];wcsncpy(dir,argv[2],CAP-1);wchar_t *p=wcsrchr(dir,L'\\');if(!p)return 2;*p=0;
    const wchar_t *k=kind(dir);char out[32];WideCharToMultiByte(CP_UTF8,0,k,-1,out,sizeof(out),NULL,NULL);DWORD n;WriteFile(GetStdHandle(STD_OUTPUT_HANDLE),out,(DWORD)strlen(out),&n,NULL);LocalFree(argv);return 0;
  }
  if(argc==3&&!wcscmp(argv[1],L"--busy")) {wchar_t name[128];if(!mutexName(argv[2],name)){LocalFree(argv);return 2;}
    HANDLE m=OpenMutexW(SYNCHRONIZE,FALSE,name);const char *out=m?"busy":"idle";if(m)CloseHandle(m);
    DWORD n;WriteFile(GetStdHandle(STD_OUTPUT_HANDLE),out,(DWORD)strlen(out),&n,NULL);LocalFree(argv);return 0;
  }
  LocalFree(argv);SetErrorMode(SEM_FAILCRITICALERRORS|SEM_NOGPFAULTERRORBOX|SEM_NOOPENFILEERRORBOX);
  wchar_t pid[32],mode[32],exeHash[65],asarHash[65],installerHash[65];HANDLE pinned=INVALID_HANDLE_VALUE;BOOL ok=FALSE;
  if(!env(L"DC_TARGET",target,CAP)||!env(L"DC_SOURCE",source,CAP)||!env(L"DC_PARENT_EXE",parentExe,CAP)||!env(L"DC_PID",pid,32)||!env(L"DC_LOG",logPath,CAP)||!env(L"DC_READY",readyPath,CAP)||!env(L"DC_RESULT",resultPath,CAP)||!env(L"DC_CANCEL",cancelPath,CAP)||!env(L"DC_BACKUP",backup,CAP)||!env(L"DC_VER",version,128)||!env(L"DC_MODE",mode,32))return 2;
  deadline=GetTickCount64()+WAIT_MS;
  if(!absolute(target)||!absolute(source)||!absolute(parentExe)||!absolute(backup)||!noReparse(target)||!noReparse(source)||!noReparse(backup)){fail("unsafe-path");goto done;}
  /* Source must be outside the target; target cannot be a filesystem root. */
  if(wcslen(target)<4||(!_wcsnicmp(source,target,wcslen(target))&&(source[wcslen(target)]==L'\\'||source[wcslen(target)]==0))){fail("source-target-overlap");goto done;}
  parent=OpenProcess(SYNCHRONIZE|PROCESS_QUERY_LIMITED_INFORMATION,FALSE,(DWORD)wcstoul(pid,NULL,10));
  if(!parent){fail("parent-open-failed");goto done;}
  wchar_t actual[CAP];DWORD len=CAP;if(!QueryFullProcessImageNameW(parent,0,actual,&len)||!samePath(actual,parentExe)||WaitForSingleObject(parent,0)!=WAIT_TIMEOUT){fail("parent-identity-mismatch");goto done;}
  wchar_t parentDir[CAP];wcscpy(parentDir,parentExe);wchar_t *slash=wcsrchr(parentDir,L'\\');if(!slash){fail("parent-path-invalid");goto done;}*slash=0;
  if(!samePath(parentDir,target)){fail("target-not-parent-directory");goto done;}
  /* Mutex name is based on canonical directory identity rather than spelling. */
  wchar_t name[128];if(!mutexName(target,name)){fail("target-identity-failed");goto done;}
  mutex=CreateMutexW(NULL,TRUE,name);if(!mutex||GetLastError()==ERROR_ALREADY_EXISTS){fail("update-already-running");goto done;}
  if(wcscmp(mode,kind(target))){fail("installation-kind-changed");goto done;}
  if(!wcscmp(mode,L"installed")) {
    // The bundled NSIS interpolates INSTDIR in a single-quoted CIM expression.
    if(wcschr(target,L'\'')){fail("nsis-single-quote-path-unsupported");goto done;}
    if(!env(L"DC_INSTALLER_SHA256",installerHash,65)){fail("installer-hash-missing");goto done;}
    pinned=CreateFileW(source,GENERIC_READ,FILE_SHARE_READ,NULL,OPEN_EXISTING,0,NULL);
    if(pinned==INVALID_HANDLE_VALUE||!sha256Handle(pinned,installerHash)){fail("installer-hash-mismatch");goto done;}
  }else if(!wcscmp(mode,L"portable")) {
    wchar_t p[CAP];if(!env(L"DC_EXE_SHA256",exeHash,65)||!env(L"DC_ASAR_SHA256",asarHash,65)){fail("payload-hash-missing");goto done;}
    pathJoin(p,source,L"DeskCode.exe");if(!sha256File(p,exeHash)){fail("payload-exe-hash-mismatch");goto done;}
    pathJoin(p,source,L"resources\\app.asar");if(!sha256File(p,asarHash)||!asarVersion(source,version)){fail("payload-version-mismatch");goto done;}
    if(exists(backup)||!mkdirs(backup)){fail("backup-create-failed");goto done;}
  }else{fail("unsupported-installation-kind");goto done;}
  if(cancelled()){SetLastError(ERROR_CANCELLED);fail("cancelled-during-preflight");goto done;}
  if(!writeStatus(readyPath,"ready","parent-handle-acquired")){fail("ready-write-failed");goto done;}acknowledged=TRUE;logLine("ready; original process handle acquired, waiting up to 60 seconds");
  deadline=GetTickCount64()+WAIT_MS;
  for(;;){DWORD w=WaitForSingleObject(parent,250);
    if(cancelled()){SetLastError(ERROR_CANCELLED);fail("cancelled-before-parent-exit");goto done;}
    if(GetTickCount64()>=deadline){SetLastError(ERROR_TIMEOUT);fail("parent-exit-timeout-no-files-changed");goto done;}
    if(w==WAIT_OBJECT_0)break;if(w!=WAIT_TIMEOUT){fail("parent-wait-failed");goto done;}
  }
  CloseHandle(parent);parent=NULL;
  if(cancelled()){fail("cancelled-before-installation");goto done;}deadline=GetTickCount64()+INSTALL_MS;
  if(!wcscmp(mode,L"installed")) {
    if(!runInstaller(pinned))goto done;
    wchar_t registered[CAP],v[128];
    if(!regString(HKEY_CURRENT_USER,REGKEY,L"InstallLocation",registered,CAP)||!samePath(target,registered)||!regString(HKEY_CURRENT_USER,UNKEY,L"DisplayVersion",v,128)||wcscmp(v,version)||!asarVersion(target,version)){fail("installed-result-mismatch");goto done;}
  }else {
    wchar_t p[CAP];pathJoin(p,source,L"DeskCode.exe");if(!sha256File(p,exeHash)){fail("payload-changed-after-ready");goto done;}
    pathJoin(p,source,L"resources\\app.asar");if(!sha256File(p,asarHash)){fail("payload-changed-after-ready");goto done;}
    if(!copyTree(L"")){rollback();goto done;}
    pathJoin(p,target,L"DeskCode.exe");BOOL valid=sha256File(p,exeHash);pathJoin(p,target,L"resources\\app.asar");
    if(!valid||!sha256File(p,asarHash)||!asarVersion(target,version)){fail("copied-result-mismatch");rollback();goto done;}
  }
  if(!withinDeadline())goto done;
  // The installer no longer needs its pinned file; release it before the new
  // app attempts to clean the successful update directory.
  if(pinned!=INVALID_HANDLE_VALUE){CloseHandle(pinned);pinned=INVALID_HANDLE_VALUE;}
  if(!writeStatus(resultPath,"installed","verified-before-restart")){fail("result-write-failed");goto done;}
  if(!restart())goto done;ok=TRUE;
 done:
  if(pinned!=INVALID_HANDLE_VALUE)CloseHandle(pinned);if(parent)CloseHandle(parent);
  if(!ok){writeStatus(resultPath,"failed",failure);logLine("update stopped; no automatic old-app restart. Keep installer/payload and backup. Open install.log and use the release page for manual recovery.");
    if(acknowledged&&!exists(cancelPath)&&!GetEnvironmentVariableW(L"DC_NO_OPEN_LOG",NULL,0))ShellExecuteW(NULL,L"open",logPath,NULL,NULL,SW_SHOWNORMAL);
  }
  if(mutex){ReleaseMutex(mutex);CloseHandle(mutex);}for(Change *c=changes;c;){Change *n=c->next;free(c->dest);free(c->saved);free(c);c=n;}
  return ok?0:1;
}
