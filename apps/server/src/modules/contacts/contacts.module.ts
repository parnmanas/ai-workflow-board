import { Module } from '@nestjs/common';
import { AuthGuard } from '../../common/guards/auth.guard';
import { SharedServicesModule } from '../../services/shared-services.module';
import { ContactBookService } from './contact-book.service';
import { ContactCardService } from './contact-card.service';
import { ContactDaysService } from './contact-days.service';
import { ContactHistoryService } from './contact-history.service';
import { ContactImportService } from './contact-import.service';
import { ContactLinksService } from './contact-links.service';
import { ContactPhoneService } from './contact-phone.service';
import { ContactPhotosService } from './contact-photos.service';
import { ContactSearchService } from './contact-search.service';
import { ContactSourcesService } from './contact-sources.service';
import { ContactsController, ContactsPublicController } from './contacts.controller';
import { ContactsService } from './contacts.service';
import { ContactGoogleWriterService } from './google/contact-google-writer.service';
import { ContactGoogleService } from './google/contact-google.service';

/** Contacts (docs/contacts.md). The public controller comes first: its fixed paths must not be read as a person's id. */
@Module({
  imports: [SharedServicesModule],
  controllers: [ContactsPublicController, ContactsController],
  providers: [
    AuthGuard, ContactBookService, ContactsService, ContactSearchService, ContactHistoryService, ContactDaysService, ContactPhotosService, ContactImportService, ContactLinksService, ContactGoogleService, ContactGoogleWriterService,
    ContactPhoneService, ContactSourcesService, ContactCardService,
  ],
  exports: [ContactBookService, ContactsService, ContactSearchService],
})
export class ContactsModule {}
