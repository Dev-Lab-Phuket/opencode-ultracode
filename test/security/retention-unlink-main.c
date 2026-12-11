#include <fcntl.h>
#include <unistd.h>
int uc_unlink(int,const char *);
int main(int argc,char **argv){if(argc!=3)return 90;int fd=open(argv[1],O_RDONLY|O_DIRECTORY|O_NOFOLLOW);if(fd<0)return 91;int result=uc_unlink(fd,argv[2]);close(fd);return result;}
