import {projectOwner} from '../../src/host/project-owner';
try{const owner=await projectOwner(process.argv[2]!,process.argv[3]!);await owner.dispose(async()=>{owner.store.release();owner.store.close();});process.exitCode=1;}catch(error){if(String(error).includes('OWNER_ALIVE'))console.log('OWNER_ALIVE');else throw error;}
