package dev.loadpilot;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.loadpilot.integrations.*;
import dev.loadpilot.targets.Target;
import dev.loadpilot.targets.TargetStore;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

class InspectionCapacityTest {
    @Test void capacityRejectsExcessWorkWithoutQueueAndReleasesAfterFailure() throws Exception {
        var targets=mock(TargetStore.class); var entered=new CountDownLatch(4); var release=new CountDownLatch(1);
        when(targets.get(any())).thenAnswer(call->{entered.countDown();release.await(3,TimeUnit.SECONDS);throw new ConnectionProblem(404,"FIXTURE_STOP","fixture");});
        var inspector=new SystemInspector(targets,mock(ConnectionStore.class),new EndpointPolicy("",""),new ObjectMapper());
        var threads=Executors.newFixedThreadPool(4); var tasks=new ArrayList<Future<?>>();
        try {
            for(int i=0;i<4;i++) tasks.add(threads.submit(()->inspector.inspect(UUID.randomUUID())));
            assertThat(entered.await(2,TimeUnit.SECONDS)).isTrue();
            assertThatThrownBy(()->inspector.inspect(UUID.randomUUID())).isInstanceOfSatisfying(ConnectionProblem.class,error->{
                assertThat(error.code()).isEqualTo("INSPECTION_BUSY");
                assertThat(error.retryAfterSeconds()).isEqualTo(2);
            });
            release.countDown();
            for(var task:tasks) assertThatThrownBy(()->task.get(2,TimeUnit.SECONDS)).isInstanceOf(ExecutionException.class);
            assertThatThrownBy(()->inspector.inspect(UUID.randomUUID())).isInstanceOfSatisfying(ConnectionProblem.class,error->assertThat(error.code()).isEqualTo("FIXTURE_STOP"));
        } finally {release.countDown();threads.shutdownNow();}
    }

    @Test void lp07CoalescesConcurrentIdenticalTargetInspectionsOntoOnePermit() throws Exception {
        var targets=mock(TargetStore.class);
        var connections=mock(ConnectionStore.class);
        var targetId=UUID.randomUUID();
        var entered=new CountDownLatch(1);
        var release=new CountDownLatch(1);
        var target=new Target(targetId,"catalog","http://127.0.0.1:1","STAGING","ns","dep","app",null,null,1L,Instant.now(),Instant.now(),null);
        when(targets.get(targetId)).thenAnswer(call->{entered.countDown();release.await(3,TimeUnit.SECONDS);return target;});
        when(connections.material(targetId)).thenReturn(null);
        var inspector=new SystemInspector(targets,connections,new EndpointPolicy("",""),new ObjectMapper());
        var r1=new AtomicReference<Inspection>();
        var r2=new AtomicReference<Inspection>();
        var r3=new AtomicReference<Inspection>();
        var t1=new Thread(()->r1.set(inspector.inspect(targetId)));
        var t2=new Thread(()->r2.set(inspector.inspect(targetId)));
        var t3=new Thread(()->r3.set(inspector.inspect(targetId)));
        try {
            t1.start();
            assertThat(entered.await(2,TimeUnit.SECONDS)).isTrue();
            t2.start();
            t3.start();
            long deadline=System.nanoTime()+TimeUnit.SECONDS.toNanos(2);
            while ((t2.getState()!=Thread.State.WAITING || t3.getState()!=Thread.State.WAITING) && System.nanoTime()<deadline) {
                Thread.onSpinWait();
            }
            assertThat(t2.getState()).isEqualTo(Thread.State.WAITING);
            assertThat(t3.getState()).isEqualTo(Thread.State.WAITING);
            release.countDown();
            t1.join(3000); t2.join(3000); t3.join(3000);
            assertThat(r1.get()).isNotNull().isSameAs(r2.get()).isSameAs(r3.get());
            verify(targets, times(1)).get(targetId);
        } finally {release.countDown(); t1.interrupt(); t2.interrupt(); t3.interrupt();}
    }
}
