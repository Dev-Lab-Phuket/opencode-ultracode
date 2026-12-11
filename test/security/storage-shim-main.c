#include <fcntl.h>
#include <unistd.h>
#include <string.h>
int uc_publish(int,const char*,const char*,const char*,unsigned long);
int main(int argc,char**argv){if(argc!=2)return 90;int fd=open(argv[1],O_RDONLY|O_DIRECTORY);if(fd<0)return 91;int result=uc_publish(fd,".owned-fixed.tmp","fixed","payload",7);close(fd);return result;}
