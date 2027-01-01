import {Module} from '@nestjs/common';
import {N8nConnectionAdminController,N8nMeController} from './connection.controller.js';
import {N8nConnectionGuard} from './connection.guard.js';
import {N8nConnectionService} from './connection.service.js';
import {N8nEventsController} from './events.controller.js';
import {N8nActionsController} from './actions.controller.js';
import {N8nReadController} from './read.controller.js';

/** Integrazione n8n. Un solo punto d'ingresso in app.ts; i figli aggiungono controller e provider qui sotto, non in app.ts. */
@Module({controllers:[N8nConnectionAdminController,N8nMeController,N8nEventsController,N8nActionsController,N8nReadController],providers:[N8nConnectionService,N8nConnectionGuard]})
export class N8nModule {}
