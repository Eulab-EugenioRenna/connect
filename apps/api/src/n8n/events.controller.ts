import {Controller,Delete,Get,NotImplementedException,Post} from '@nestjs/common';
import {ApiTags} from '@nestjs/swagger';
import {N8nEndpoint} from './connection.guard.js';

/** GUSCIO (EUL-2360): risponde 501. Lo riempie il figlio «sottoscrizioni webhook» sostituendo questo file. */
@Controller('v1/n8n') @ApiTags('n8n')
export class N8nEventsController {
 @Post('subscriptions') @N8nEndpoint('n8n.events') subscribe(){throw new NotImplementedException('n8n_events_not_implemented');}
 @Get('subscriptions/:id') @N8nEndpoint('n8n.events') subscription(){throw new NotImplementedException('n8n_events_not_implemented');}
 @Delete('subscriptions/:id') @N8nEndpoint('n8n.events') unsubscribe(){throw new NotImplementedException('n8n_events_not_implemented');}
 @Get('events') @N8nEndpoint('n8n.events') events(){throw new NotImplementedException('n8n_events_not_implemented');}
}
