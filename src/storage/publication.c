/* Fixed-signature bridge avoids Darwin arm64 variadic openat FFI ABI. */
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <sys/stat.h>
#include <stddef.h>
/* Descriptor-relative deletion: never resolve a mutable parent path. */
int uc_unlink(int directory,const char *target){
 struct stat info;if(fstatat(directory,target,&info,AT_SYMLINK_NOFOLLOW))return errno==ENOENT?10:1;
 if(!S_ISREG(info.st_mode))return 2;
#ifdef UC_UNLINK_TEST_ERROR
 return 3;
#endif
 if(unlinkat(directory,target,0))return errno==ENOENT?10:3;
#ifdef UC_UNLINK_TEST_CRASH
 _exit(79);
#endif
 return fsync(directory)?4:0;
}
int uc_publish(int directory,const char *temporary,const char *target,const char *bytes,size_t length){
 int fd=openat(directory,temporary,O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW,0600);if(fd<0)return 1;
#ifdef UC_PUBLICATION_TEST_CRASH
 _exit(77);
#endif
 /* Existing deterministic owned temp is not removed or reused: fail closed.
    Its original reservation remains charged; retries cannot allocate more. */
 int result=0;size_t offset=0;
 while(offset<length){ssize_t n=write(fd,bytes+offset,length-offset);if(n<0&&errno==EINTR)continue;if(n<=0){result=2;break;}offset+=(size_t)n;}
#ifdef UC_PUBLICATION_TEST_CRASH_AFTER_WRITE
 _exit(78);
#endif
 if(!result&&fsync(fd))result=3;if(close(fd)&&!result)result=4;
 if(!result&&linkat(directory,temporary,directory,target,0))result=errno==EEXIST?10:5;
 if(unlinkat(directory,temporary,0)&&!result)result=6;
 if(!result&&fsync(directory))result=7;return result;
}
