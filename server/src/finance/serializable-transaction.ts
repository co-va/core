import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';

function retryable(error: unknown) {
  const value=error && typeof error==='object' ? error as {code?:unknown;meta?:{code?:unknown}} : null;
  const code=String(value?.code ?? '');
  // Prisma wraps raw SQL failures as P2010. PostgreSQL's SQLSTATE is in
  // meta.code, not the top-level Prisma code; only known transaction aborts
  // can be replayed. Do not retry other raw errors or uncertain commits.
  const sqlState=code==='P2010'?String(value?.meta?.code ?? ''):code;
  return code==='P2034'||sqlState==='40001'||sqlState==='40P01';
}

// Replay only an entire, definitely rolled-back serializable DB transaction;
// never an external transport or an uncertain commit acknowledgement.
export async function serializableTransaction<T>(prisma:PrismaService, work:(tx:Prisma.TransactionClient)=>Promise<T>, timeout?:number) {
  let lastError:unknown=null;
  const maxAttempts=5;
  for(let attempt=0;attempt<maxAttempts;attempt++){
    try {
      return await prisma.$transaction(work,{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,...(timeout?{timeout}:{})});
    } catch(error) {
      lastError=error;
      if(!retryable(error)||attempt===maxAttempts-1)throw error;
      await new Promise(resolve=>setTimeout(resolve,25*(2**attempt)+Math.floor(Math.random()*25)));
    }
  }
  throw lastError;
}
