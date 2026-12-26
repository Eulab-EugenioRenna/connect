import {Controller,Get,NotImplementedException,Post} from '@nestjs/common';
import {ApiTags} from '@nestjs/swagger';
import {N8nEndpoint} from './connection.guard.js';

/** GUSCIO (EUL-2360): risponde 501. Lo riempie il figlio «azioni» sostituendo questo file. */
@Controller('v1/n8n') @ApiTags('n8n')
export class N8nActionsController {
 @Get('sessions') @N8nEndpoint('n8n.verify') sessions(){throw new NotImplementedException('n8n_actions_not_implemented');}
 @Post('messages') @N8nEndpoint('n8n.send') send(){throw new NotImplementedException('n8n_actions_not_implemented');}
 @Get('messages/by-key/:key') @N8nEndpoint('n8n.send') message(){throw new NotImplementedException('n8n_actions_not_implemented');}
 @Post('messages/by-key/:key/withdraw') @N8nEndpoint('n8n.send') withdraw(){throw new NotImplementedException('n8n_actions_not_implemented');}
 @Post('verify') @N8nEndpoint('n8n.verify') verify(){throw new NotImplementedException('n8n_actions_not_implemented');}
}
